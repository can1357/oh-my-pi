"""OMP Python runner — subprocess wrapper used by the coding-agent host.

NDJSON protocol over stdin/stdout. Host writes one JSON object per line;
wrapper writes typed frames back.

Host -> wrapper:
  {"id": str, "code": str, "silent": bool?, "storeHistory": bool?}
  {"id": str, "code": str, "silent": bool?, "storeHistory": bool?, "cwd": str?, "filename": str?, "env": dict?}
  {"type": "tool", "id": str, "op": "describe", "names": [str]}
  {"type": "tool", "id": str, "op": "call", "name": str, "args": dict}
  {"type": "tool_cancel", "id": str}              # caller gave up: cancel an async tool call
  {"type": "memory", "id": str, "releaseAbove": int?}  # measure; above releaseAbove and idle, release first
  {"type": "interrupt", "id": str}                # interrupt this cell; a SIGINT follows
  {"type": "exit"}                                # graceful shutdown

Wrapper -> host:
  {"type": "started",     "id": ...}
  {"type": "stdout",      "id": ..., "data": str}
  {"type": "stderr",      "id": ..., "data": str}
  {"type": "view",        "id": ..., "text": str, "view": {"kind": "table"|"json"|"markdown", ...}}
  {"type": "image",       "id": ..., "image": {"mimeType": str, "data": base64,
                              "detail"?: str, "url"?: str, "providerFile"?: dict}}
  {"type": "status",      "id": ..., "event": {"op": str, ...}}
  {"type": "reply",       "id": ..., "value": <tool envelope>}
                              (memory: {"footprint": int|null, "released"?: {"caches": int, "footprint": int|null}})
  {"type": "error",       "id": ..., "ename": str, "evalue": str, "traceback": [str]}
  {"type": "done",        "id": ..., "status": "ok"|"error",
                              "executionCount": int, "cancelled": bool}

The runner is intentionally self-contained: no third-party imports, no IPython.
Magics are translated by a small line-scanner before AST parsing. `print` and
the trailing-expression echo write plain text to stdout; for images, data
frames, Markdown objects and large structures they also emit `image`/`view`
frames (a `view` pretty-prints text the cell already printed).
"""

from __future__ import annotations

import ast
import asyncio
import base64
import builtins
import codecs
import contextvars
import functools
import gc
import inspect
import io
import itertools
import json
import hashlib
import linecache
import locale
import math
import os
import re
import runpy
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
import tokenize
from pathlib import Path
from typing import Any, Callable

# ---------------------------------------------------------------------------
# Frame writer
# ---------------------------------------------------------------------------

# Frames travel on a private dup of the original stdout. fd 1 itself is then
# repointed at a capture pipe: child processes spawned by user code without
# stdout=PIPE inherit fd 1, and their output is forwarded to the host as
# regular stdout frames by a drain thread instead of being written raw into
# the NDJSON channel (where it would be dropped as invalid JSON — or worse,
# spoof a frame). The wire protocol is unchanged: the host still reads NDJSON
# frames from the subprocess stdout.
_RAW_STDERR = sys.__stderr__
try:
    _FRAME_FD = os.dup(sys.__stdout__.fileno())
    _RAW_STDOUT = os.fdopen(_FRAME_FD, "w", encoding="utf-8", errors="backslashreplace")
    _CAPTURE_READ_FD, _capture_write_fd = os.pipe()
    os.dup2(_capture_write_fd, sys.__stdout__.fileno())
    os.close(_capture_write_fd)
except (AttributeError, OSError, ValueError, io.UnsupportedOperation):
    _RAW_STDOUT = sys.__stdout__
    _CAPTURE_READ_FD = None
_OUT_LOCK = threading.Lock()

# Requests likewise arrive on a private dup of the original stdin, and fd 0
# itself is repointed at os.devnull: user code, and every process it spawns
# without an explicit stdin, then reads immediate EOF instead of blocking on
# (or stealing frames from) a control channel that stays open for the
# kernel's whole life. The host still writes NDJSON requests to the
# subprocess stdin.
try:
    _CONTROL_FD = os.dup(sys.__stdin__.fileno())
    _CONTROL_IN = os.fdopen(_CONTROL_FD, "r", encoding="utf-8")
    _devnull_fd = os.open(os.devnull, os.O_RDONLY)
    os.dup2(_devnull_fd, sys.__stdin__.fileno())
    os.close(_devnull_fd)
except (AttributeError, OSError, ValueError, io.UnsupportedOperation):
    _CONTROL_IN = sys.__stdin__


def _json_default(o: Any) -> Any:
    try:
        return repr(o)
    except Exception:
        return f"<unrepr {type(o).__name__}>"


def _emit(frame: dict) -> None:
    """Serialize a frame and write it to the host as a single NDJSON line."""
    line = json.dumps(frame, ensure_ascii=False, default=_json_default)
    with _OUT_LOCK:
        _RAW_STDOUT.write(line)
        _RAW_STDOUT.write("\n")
        _RAW_STDOUT.flush()


# ---------------------------------------------------------------------------
# User stdout/stderr proxies
# ---------------------------------------------------------------------------


class _StreamProxy(io.TextIOBase):
    """Emit ``write()`` data as typed frames tied to the current request.

    Writes are coalesced per request: a frame is emitted once the buffer holds
    a complete line (everything up to the last newline goes out together) or
    grows past ``_MAX_BUFFER`` bytes, so the common ``print()`` pair of
    ``write(text)`` + ``write("\\n")`` costs one frame instead of two. Partial
    lines are bounded by ``flush()`` and the end-of-request flush.
    """

    _MAX_BUFFER = 8192

    def __init__(self, kind: str) -> None:
        super().__init__()
        self._kind = kind
        self._lock = threading.Lock()
        self._buffers: dict[str, str] = {}

    def writable(self) -> bool:  # noqa: D401 - protocol method
        return True

    def isatty(self) -> bool:  # noqa: D401 - protocol method
        return False

    def write(self, data: Any) -> int:  # type: ignore[override]
        if not isinstance(data, str):
            data = str(data)
        if not data:
            return 0
        rid = _CURRENT_RID.get()
        if rid is None:
            _RAW_STDERR.write(data)
            _RAW_STDERR.flush()
            return len(data)
        emit_text = None
        with self._lock:
            buf = self._buffers.pop(rid, "") + data
            if len(buf) >= self._MAX_BUFFER:
                emit_text = buf
            else:
                nl = buf.rfind("\n")
                if nl >= 0:
                    emit_text = buf[: nl + 1]
                    rest = buf[nl + 1 :]
                    if rest:
                        self._buffers[rid] = rest
                else:
                    self._buffers[rid] = buf
        if emit_text:
            _emit({"type": self._kind, "id": rid, "data": emit_text})
        return len(data)

    def flush(self) -> None:  # noqa: D401 - protocol method
        rid = _CURRENT_RID.get()
        if rid is not None:
            self.flush_rid(rid)
        return None

    def flush_rid(self, rid: str) -> None:
        """Flush any buffered partial line for ``rid`` as its own frame."""
        with self._lock:
            buf = self._buffers.pop(rid, None)
        if buf:
            _emit({"type": self._kind, "id": rid, "data": buf})


def _flush_stream_proxies(rid: str) -> None:
    """Drain buffered proxy output for ``rid`` (called before its done frame)."""
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, _StreamProxy):
            stream.flush_rid(rid)


# ---------------------------------------------------------------------------
# Runner state
# ---------------------------------------------------------------------------


class _RunnerState:
    def __init__(self) -> None:
        self.execution_count: int = 0
        self.cancel_requested: bool = False
        # User globals — kept across requests when running in session mode.
        self.user_ns: dict[str, Any] = {
            "__name__": "__main__",
            "__doc__": None,
            "__builtins__": builtins,
        }
        self.last_install_marker: int = 0
        self.loop: asyncio.AbstractEventLoop | None = None
        self.active_executions: int = 0
        # In-flight cells by request id (``None`` while queued on the control
        # channel, then the running ``asyncio.Task``), the ids the host asked
        # to interrupt, and the tasks cancelled while parked on an ``await``.
        self.executing_tasks: dict[str, asyncio.Task | None] = {}
        self.interrupt_ids: set[str] = set()
        self.interrupted_tasks: set[asyncio.Task] = set()
        # POSIX reads interrupt requests while cells run, so a SIGINT acts only
        # on the cells they name. Windows runs one cell at a time.
        self.targeted_interrupts: bool = False
        # Best-effort attribution target for captured fd-1 bytes (child
        # processes inheriting stdout). With overlapping requests the most
        # recently started one wins — strictly better than dropping the bytes.
        self.capture_rid: str | None = None


_CURRENT_RID: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "omp_current_rid", default=None
)
_CURRENT_DISPLAYED_MATPLOTLIB_FIGURE_IDS: contextvars.ContextVar[set[int] | None] = (
    contextvars.ContextVar(
        "omp_displayed_matplotlib_figure_ids",
        default=None,
    )
)
# Per run: the small views each print site sent, or -1 once it sent a full-size one.
_CURRENT_VIEW_SITES: contextvars.ContextVar[dict[str, int] | None] = contextvars.ContextVar(
    "omp_view_sites", default=None
)
# Per run: values prelude helpers printed themselves or were told to keep quiet; the
# trailing-expression echo leaves them out (matched by identity).
_CURRENT_ECHO_SKIPS: contextvars.ContextVar[list[Any] | None] = contextvars.ContextVar(
    "omp_echo_skips", default=None
)


_STATE = _RunnerState()

def _drain_captured_stdout() -> None:
    """Forward bytes written to the captured fd 1 as stdout frames.

    Runs on a daemon thread for the life of the process. Child processes that
    inherit fd 1 (any ``subprocess`` call without ``stdout=PIPE``) land here.
    """
    if _CAPTURE_READ_FD is None:
        return
    import codecs

    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    while True:
        try:
            chunk = os.read(_CAPTURE_READ_FD, 65536)
        except OSError:
            return
        if not chunk:
            return
        text = decoder.decode(chunk)
        if not text:
            continue
        rid = _STATE.capture_rid
        if rid is None:
            _RAW_STDERR.write(text)
            _RAW_STDERR.flush()
        else:
            _emit({"type": "stdout", "id": rid, "data": text})


def _start_capture_drain() -> None:
    if _CAPTURE_READ_FD is None:
        return
    thread = threading.Thread(
        target=_drain_captured_stdout, name="omp-fd1-capture", daemon=True
    )
    thread.start()


# ---------------------------------------------------------------------------
# Magic source transformer
# ---------------------------------------------------------------------------


_MAGIC_LINE_RE = re.compile(
    r"^(?P<indent>[ \t]*)(?P<name>[A-Za-z_][A-Za-z_0-9]*)(?:[ \t]+(?P<args>.*))?$"
)
_ASSIGN_LINE_RE = re.compile(
    r"^(?P<indent>[ \t]*)(?P<lhs>[A-Za-z_][A-Za-z_0-9.\[\], ]*?)\s*=\s*(?P<rhs>.+)$"
)


def _fold_continuations(lines: list[str], start: int) -> tuple[str, int]:
    """Fold trailing backslash continuations starting at ``start``. Returns
    ``(folded_text, lines_consumed)``."""
    parts: list[str] = []
    i = start
    while i < len(lines):
        line = lines[i]
        if line.endswith("\\"):
            parts.append(line[:-1])
            i += 1
            continue
        parts.append(line)
        i += 1
        break
    return ("".join(parts), i - start)


def _quote_arg(text: str) -> str:
    """Return a Python string literal that round-trips ``text`` exactly."""
    return json.dumps(text, ensure_ascii=False)


_OPEN_TO_CLOSE_BRACKET = {"(": ")", "[": "]", "{": "}"}
_CLOSE_BRACKETS = frozenset(_OPEN_TO_CLOSE_BRACKET.values())
_STRING_START_TOKENS = {
    getattr(tokenize, name, -1) for name in ("FSTRING_START", "TSTRING_START")
}
_STRING_END_TOKENS = {
    getattr(tokenize, name, -1) for name in ("FSTRING_END", "TSTRING_END")
}


def _magic_line_indices(lines: list[str]) -> set[int]:
    """Find command lines at statement boundaries outside strings and continuations."""
    indices: set[int] = set()
    offset = 0
    while offset < len(lines):
        # A synthetic enclosing expression suppresses indentation checks when
        # restarting in the middle of a suite; track continuation state from
        # the submitted lines between those synthetic parentheses only.
        stream = itertools.chain(
            ("(\n",),
            (line + "\n" for line in itertools.islice(lines, offset, None)),
            (")\n",),
        )
        bracket_stack: list[str] = []
        at_statement_start = True
        last_nl_row = offset - 1
        string_depth = 0
        try:
            for item in tokenize.generate_tokens(lambda: next(stream, "")):
                if item.type in _STRING_START_TOKENS:
                    string_depth += 1
                    at_statement_start = False
                    continue
                if item.type in _STRING_END_TOKENS:
                    string_depth -= 1
                    continue
                if string_depth or item.type in (
                    tokenize.INDENT, tokenize.DEDENT, tokenize.ENDMARKER, tokenize.COMMENT,
                ) or (item.type == tokenize.ERRORTOKEN and item.string.isspace()):
                    # Python < 3.12 emits indentation before `!` as one
                    # whitespace ERRORTOKEN per column.
                    continue
                row = offset + item.start[0] - 2
                if row < offset or row >= len(lines):
                    continue
                if item.type in (tokenize.NL, tokenize.NEWLINE):
                    if not bracket_stack:
                        at_statement_start = True
                        last_nl_row = row
                    continue
                is_statement_start = (
                    at_statement_start and not bracket_stack and last_nl_row == row - 1
                )
                at_statement_start = False
                if item.type == tokenize.OP:
                    if item.string in _OPEN_TO_CLOSE_BRACKET:
                        bracket_stack.append(_OPEN_TO_CLOSE_BRACKET[item.string])
                    elif item.string in _CLOSE_BRACKETS:
                        if not bracket_stack or bracket_stack[-1] != item.string:
                            return indices
                        bracket_stack.pop()
                if not is_statement_start:
                    continue
                stripped = lines[row].lstrip()
                if item.start[1] != len(lines[row]) - len(stripped):
                    continue
                assignment = _ASSIGN_LINE_RE.match(lines[row])
                rhs = assignment.group("rhs").strip() if assignment else ""
                if not stripped.startswith(("%", "!")) and not rhs.startswith(("%", "!")):
                    continue
                indices.add(row)
                if stripped.startswith("%%"):
                    return indices
                # Shell quotes and cell/line magic arguments are not Python.
                # Restart after the command instead of tokenizing its payload.
                consumed = _fold_continuations(lines, row)[1] if stripped.startswith(("%", "!")) else 1
                offset = row + consumed
                break
            else:
                return indices
        except (tokenize.TokenError, IndentationError):
            # Leave incomplete Python source to the ordinary syntax-error path.
            return indices
    return indices


# Blank lines plus `//`, `/* */`, and `#` comments, matched from the start of a cell.
_COMMENT_PREAMBLE_RE = re.compile(r"(?:\s+|//[^\n]*|/\*.*?\*/|#[^\n]*)*", re.DOTALL)


def _strip_c_comment_preamble(source: str) -> str:
    """Blank the C-style comment preamble some models put atop Python cells.

    Only text before the first statement is touched, and only when it contains a
    ``//`` or ``/* */`` comment (neither can open valid Python). Stripped spans
    become newlines so traceback line numbers still match the submitted source.
    """
    end = _COMMENT_PREAMBLE_RE.match(source).end()
    # Keep the first statement's own indentation; Python reports it as before.
    line_start = source.rfind("\n", 0, end) + 1
    if not source[line_start:end].strip():
        end = line_start
    preamble = source[:end]
    if "//" not in preamble and "/*" not in preamble:
        return source
    return "\n" * preamble.count("\n") + source[end:]


def transform_cell(source: str) -> str:
    """Translate IPython-style magics + shell escapes into plain Python.

    Rules
    -----
    * ``%name args``              -> ``__omp_magic("name", "args")``
    * ``%load path``              -> ``await __omp_magic_async("load", "path")``
    * ``var = %name args``        -> ``var = __omp_magic("name", "args")``
    * ``!cmd``                    -> ``__omp_shell("cmd")``
    * ``var = !cmd``              -> ``var = __omp_shell("cmd")``
    * ``%%name args\\n<body>``    -> ``__omp_magic_cell("name", "args", "<body>")``
      (cell magic must be the first non-whitespace token of a top-level line and
      consumes the remainder of the cell)

    Python tokenization identifies command lines at logical statement
    boundaries outside strings, comments, and line continuations. Real command
    payloads are skipped before resuming lexical scanning so shell quoting
    cannot change how subsequent Python source is interpreted.

    A leading ``//`` / ``/* */`` comment preamble is blanked first; see
    :func:`_strip_c_comment_preamble`.
    """

    source = _strip_c_comment_preamble(source)
    if "%" not in source and "!" not in source:
        return source

    lines = source.splitlines()
    magic_lines = _magic_line_indices(lines)
    out: list[str] = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if i not in magic_lines:
            out.append(line)
            i += 1
            continue
        stripped = line.lstrip()
        indent = line[: len(line) - len(stripped)]

        # Cell magic — consumes from here to EOF.
        if stripped.startswith("%%"):
            head, _ = _split_magic_head(stripped[2:])
            name, args = head
            body_lines = lines[i + 1 :]
            body = "\n".join(body_lines)
            out.append(
                f"{indent}__omp_magic_cell({_quote_arg(name)}, {_quote_arg(args)}, {_quote_arg(body)})"
            )
            return "\n".join(out)

        # Line magic / shell at start of line.
        if stripped.startswith("%") and not stripped.startswith("%%"):
            folded, consumed = _fold_continuations(lines, i)
            stripped_folded = folded.lstrip()
            indent = folded[: len(folded) - len(stripped_folded)]
            head, _ = _split_magic_head(stripped_folded[1:])
            name, args = head
            call = "__omp_magic_async" if name == "load" else "__omp_magic"
            prefix = "await " if name == "load" else ""
            out.append(f"{indent}{prefix}{call}({_quote_arg(name)}, {_quote_arg(args)})")
            i += consumed
            continue

        if stripped.startswith("!"):
            folded, consumed = _fold_continuations(lines, i)
            stripped_folded = folded.lstrip()
            indent = folded[: len(folded) - len(stripped_folded)]
            cmd = stripped_folded[1:].strip()
            out.append(f"{indent}__omp_shell({_quote_arg(cmd)})")
            i += consumed
            continue

        # Assignment forms: var = %magic / var = !cmd
        m = _ASSIGN_LINE_RE.match(line)
        if m:
            rhs = m.group("rhs").strip()
            if rhs.startswith("!"):
                cmd = rhs[1:].strip()
                out.append(
                    f"{m.group('indent')}{m.group('lhs').rstrip()} = __omp_shell({_quote_arg(cmd)})"
                )
                i += 1
                continue
            if rhs.startswith("%") and not rhs.startswith("%%"):
                head, _ = _split_magic_head(rhs[1:])
                name, args = head
                call = "__omp_magic_async" if name == "load" else "__omp_magic"
                prefix = "await " if name == "load" else ""
                out.append(
                    f"{m.group('indent')}{m.group('lhs').rstrip()} = {prefix}{call}({_quote_arg(name)}, {_quote_arg(args)})"
                )
                i += 1
                continue

        out.append(line)
        i += 1

    return "\n".join(out)


def _split_magic_head(text: str) -> tuple[tuple[str, str], str]:
    """Split ``"name rest"`` into ``("name", "rest")``."""
    text = text.lstrip()
    if not text:
        return ("", ""), ""
    m = re.match(r"([A-Za-z_][A-Za-z_0-9]*)(?:\s+(.*))?$", text)
    if not m:
        return ("", text), ""
    return (m.group(1), (m.group(2) or "").rstrip()), ""


# ---------------------------------------------------------------------------
# Magic registry
# ---------------------------------------------------------------------------


_LINE_MAGICS: dict[str, Callable[[str], Any]] = {}
_CELL_MAGICS: dict[str, Callable[[str, str], Any]] = {}


def line_magic(name: str) -> Callable[[Callable[[str], Any]], Callable[[str], Any]]:
    def decorator(fn: Callable[[str], Any]) -> Callable[[str], Any]:
        _LINE_MAGICS[name] = fn
        return fn

    return decorator


def cell_magic(
    name: str,
) -> Callable[[Callable[[str, str], Any]], Callable[[str, str], Any]]:
    def decorator(fn: Callable[[str, str], Any]) -> Callable[[str, str], Any]:
        _CELL_MAGICS[name] = fn
        return fn

    return decorator


def _emit_status(op: str, **data: Any) -> None:
    """Emit a structured status event for TUI rendering."""
    rid = _CURRENT_RID.get()
    if rid is None:
        return
    _emit({"type": "status", "id": rid, "event": {"op": op, **data}})


_SHELL_READ_CHUNK_BYTES = 8192
_SHELL_OUTPUT_MAX_BYTES = 1024 * 1024
_SHELL_OUTPUT_MAX_LINES = 3000
_SHELL_RESULT_CAPTURE_BYTES = _SHELL_OUTPUT_MAX_BYTES
_PIP_LINE_SCAN_CHARS = 64 * 1024
_SHELL_TRUNCATION_NOTICE = (
    f"[shell output truncated: over {_SHELL_OUTPUT_MAX_BYTES} bytes "
    f"or {_SHELL_OUTPUT_MAX_LINES} lines]\n"
)


def _process_output_encoding() -> str:
    return locale.getpreferredencoding(False) or "utf-8"


def _process_output_decoder(encoding: str) -> codecs.IncrementalDecoder:
    return codecs.getincrementaldecoder(encoding)(errors="strict")


def _take_prefix_by_lines(text: str, max_lines: int) -> str:
    if max_lines <= 0:
        return ""
    cursor = 0
    for _ in range(max_lines):
        newline = text.find("\n", cursor)
        if newline < 0:
            return text
        cursor = newline + 1
    return text[:cursor]


def _take_prefix_by_encoded_bytes(text: str, max_bytes: int, encoding: str) -> str:
    if max_bytes <= 0:
        return ""
    if len(text.encode(encoding, errors="strict")) <= max_bytes:
        return text
    lo = 0
    hi = len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if len(text[:mid].encode(encoding, errors="strict")) <= max_bytes:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo]


class _ShellOutputLimiter:
    def __init__(self, *, max_bytes: int, max_lines: int, encoding: str) -> None:
        self._remaining_bytes = max_bytes
        self._remaining_lines = max_lines
        self._encoding = encoding
        self._truncated = False
        self._at_line_start = True

    def write(self, text: str) -> None:
        if not text or self._truncated:
            return
        limited = _take_prefix_by_lines(text, self._remaining_lines)
        truncated = limited != text
        byte_limited = _take_prefix_by_encoded_bytes(
            limited, self._remaining_bytes, self._encoding
        )
        truncated = truncated or byte_limited != limited
        if byte_limited:
            sys.stdout.write(byte_limited)
            sys.stdout.flush()
            self._remaining_bytes -= len(
                byte_limited.encode(self._encoding, errors="strict")
            )
            self._remaining_lines -= byte_limited.count("\n")
            self._at_line_start = byte_limited.endswith("\n")
        if truncated:
            self._emit_truncation_notice()

    def _emit_truncation_notice(self) -> None:
        if self._truncated:
            return
        prefix = "" if self._at_line_start else "\n"
        sys.stdout.write(prefix + _SHELL_TRUNCATION_NOTICE)
        sys.stdout.flush()
        self._truncated = True


def _stream_process_output(
    proc: subprocess.Popen, on_text: Callable[[str], None] | None = None
) -> None:
    assert proc.stdout is not None
    encoding = _process_output_encoding()
    decoder = _process_output_decoder(encoding)
    limiter = _ShellOutputLimiter(
        max_bytes=_SHELL_OUTPUT_MAX_BYTES,
        max_lines=_SHELL_OUTPUT_MAX_LINES,
        encoding=encoding,
    )
    while True:
        chunk = os.read(proc.stdout.fileno(), _SHELL_READ_CHUNK_BYTES)
        if not chunk:
            break
        text = decoder.decode(chunk)
        if text:
            limiter.write(text)
            if on_text is not None:
                on_text(text)
    tail = decoder.decode(b"", final=True)
    if tail:
        limiter.write(tail)
        if on_text is not None:
            on_text(tail)


class _BoundedTextCapture:
    def __init__(self, max_bytes: int, max_lines: int, encoding: str) -> None:
        self._remaining_bytes = max_bytes
        self._remaining_lines = max_lines
        self._encoding = encoding
        self._parts: list[str] = []

    def add(self, text: str) -> None:
        if self._remaining_bytes <= 0 or self._remaining_lines <= 0:
            return
        line_limited = _take_prefix_by_lines(text, self._remaining_lines)
        part = _take_prefix_by_encoded_bytes(
            line_limited, self._remaining_bytes, self._encoding
        )
        if not part:
            return
        self._parts.append(part)
        self._remaining_bytes -= len(part.encode(self._encoding, errors="strict"))
        self._remaining_lines -= part.count("\n")

    def text(self) -> str:
        return "".join(self._parts)


class _BoundedLineScanner:
    def __init__(self, max_chars: int, on_line: Callable[[str], None]) -> None:
        self._max_chars = max_chars
        self._on_line = on_line
        self._partial = ""

    def add(self, text: str) -> None:
        data = self._partial + text
        lines = data.splitlines(keepends=True)
        if not lines:
            return
        if lines[-1].endswith(("\n", "\r")):
            self._partial = ""
        else:
            self._partial = lines.pop()
        for line in lines:
            self._on_line(line)
        if len(self._partial) > self._max_chars:
            self._partial = self._partial[-self._max_chars :]

    def finish(self) -> None:
        if self._partial:
            self._on_line(self._partial)
            self._partial = ""


@line_magic("pip")
def _magic_pip(args: str) -> None:
    argv = shlex.split(args) if args else ["--help"]
    # Installs are host work, not cell compute: suspend the eval watchdog (same
    # protocol as bridge waits in bridge-timeout.ts). Caller aborts still apply.
    _emit_status("timeout-pause")
    try:
        _run_pip(argv, args)
    finally:
        _emit_status("timeout-resume")


def _has_pip() -> bool:
    import importlib.util

    importlib.invalidate_caches()
    try:
        return importlib.util.find_spec("pip") is not None
    except (ImportError, ValueError):
        return False


def _procfs_usable() -> bool:
    # /proc can be missing, unreadable or an empty unmounted directory (some
    # containers and chroots); a mounted procfs lists this process. One
    # inherited from a parent PID namespace lists outer pids, which can collide
    # with ours (init is 1 in both) but never match its parents to our children:
    # its /proc/self is this process under another pid.
    try:
        if str(os.getpid()) not in os.listdir("/proc"):
            return False
        with open("/proc/self/stat", "rb") as stat:
            return int(stat.read().split(b" ", 1)[0]) == os.getpid()
    except (OSError, ValueError):
        return False


def _child_pids() -> dict[int, list[int]]:
    """Map each live pid to the pids of its children."""
    children: dict[int, list[int]] = {}
    if sys.platform.startswith("linux"):
        try:
            entries = os.listdir("/proc")
        except OSError:
            return children
        for entry in entries:
            if not entry.isdigit():
                continue
            try:
                with open(f"/proc/{entry}/stat", "rb") as stat:
                    ppid = int(stat.read().rsplit(b")", 1)[1].split()[1])
            except (OSError, ValueError, IndexError):
                continue
            children.setdefault(ppid, []).append(int(entry))
        return children
    try:
        listing = subprocess.run(
            # /bin/ps first: the kernel's PATH is the user's and may not hold it.
            ["/bin/ps" if os.path.exists("/bin/ps") else "ps", "-A", "-o", "pid=,ppid="],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=True,
        ).stdout
    except (OSError, subprocess.CalledProcessError):
        return children
    for line in listing.splitlines():
        fields = line.split()
        if len(fields) == 2:
            children.setdefault(int(fields[1]), []).append(int(fields[0]))
    return children


def _kill_process_tree(proc: subprocess.Popen) -> None:
    # Installers spawn their own children (ensurepip runs pip in one, source
    # builds run backends and compilers), so killing `proc` alone is not enough.
    # The tree stays in the kernel's process group so kernel shutdown still
    # reaches it.
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        proc.kill()
        proc.wait()
        return
    # Stop each process before listing its children, so nothing can spawn
    # behind the walk; then kill every stopped process.
    stopped: list[int] = []
    level = [proc.pid]
    while level:
        for pid in level:
            try:
                os.kill(pid, signal.SIGSTOP)
            except ProcessLookupError:
                continue
            stopped.append(pid)
        children = _child_pids()
        level = [child for pid in level for child in children.get(pid, ())]
    for pid in stopped:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    proc.wait()


def _run_installer(
    cmd: list[str],
    on_text: Callable[[str], None] | None = None,
    env: dict[str, str] | None = None,
) -> int:
    if sys.platform.startswith("linux") and not _procfs_usable():
        return _run_guarded_installer(cmd, on_text, env)
    # stdin=DEVNULL: see _run_shell_body.
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=env,
    )
    try:
        _stream_process_output(proc, on_text)
        return proc.wait()
    except BaseException:
        # Cancelling the cell interrupts only the kernel: stop the installer too.
        _kill_process_tree(proc)
        raise


# Parent of the installer in a session of its own. Its stdin is a pipe only the
# kernel writes to, which reads EOF once the kernel closes it or exits by any
# means (SIGKILL included); the whole group dies with it then.
_INSTALLER_GUARD = """\
import os, signal, subprocess, sys, threading
def guard():
    while os.read(0, 1):
        pass
    os.killpg(0, signal.SIGKILL)
threading.Thread(target=guard, daemon=True).start()
code = subprocess.call(sys.argv[1:], stdin=subprocess.DEVNULL)
sys.exit(code if code >= 0 else 128 - code)
"""


def _run_guarded_installer(
    cmd: list[str],
    on_text: Callable[[str], None] | None,
    env: dict[str, str] | None,
) -> int:
    # Without procfs nothing on Linux can list processes (ps reads /proc too),
    # so the installer cannot stay in the kernel's group to be walked: it runs
    # in a group of its own, under a guard that kills the group when the kernel
    # goes, since kernel shutdown sweeps only the kernel's group.
    read_end, write_end = os.pipe()
    proc: subprocess.Popen | None = None
    try:
        try:
            proc = subprocess.Popen(
                [sys.executable, "-I", "-c", _INSTALLER_GUARD, *cmd],
                stdin=read_end,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                env=env,
                start_new_session=True,
            )
        finally:
            os.close(read_end)
        _stream_process_output(proc, on_text)
        return proc.wait()
    finally:
        # Ends the guard, so a cancel landing inside Popen still stops the tree.
        os.close(write_end)
        if proc is not None:
            # A cancel, or what the installer left running once it exited.
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()


def _bootstrap_pip() -> int:
    # Environments made by `uv venv` ship without pip. Install it from the
    # stdlib wheel; where ensurepip is missing or disabled (Debian's system
    # Python), have uv install it into the kernel's interpreter instead.
    code = _run_installer([sys.executable, "-m", "ensurepip"])
    uv = shutil.which("uv")
    if code == 0 or uv is None:
        return code
    return _run_installer(
        [uv, "pip", "install", "pip"],
        env={**os.environ, "UV_PYTHON": sys.executable},
    )


def _run_pip(argv: list[str], args: str) -> None:
    if not _has_pip():
        code = _bootstrap_pip()
        if code != 0:
            sys.stderr.write(
                f"%pip: {sys.executable} has no pip and it could not be bootstrapped"
                " (ensurepip failed and `uv` is not on PATH). Install `uv`, or your distribution's"
                " python3-pip/python3-venv package, then retry.\n"
            )
            _emit_status("pip", args=args, installed=[], exit_code=code)
            return
    installed_packages: list[str] = []

    def scan_pip_line(raw_line: str) -> None:
        m = re.search(r"Successfully installed\s+(.+)$", raw_line)
        if m:
            for token in m.group(1).split():
                # Token is name-version; drop the version suffix.
                pkg = token.rsplit("-", 1)[0]
                installed_packages.append(pkg.replace("_", "-"))

    scanner = _BoundedLineScanner(_PIP_LINE_SCAN_CHARS, scan_pip_line)
    returncode = _run_installer([sys.executable, "-m", "pip", *argv], scanner.add)
    scanner.finish()
    if installed_packages:
        import importlib

        importlib.invalidate_caches()
        prefixes = {pkg.lower().replace("-", "_") for pkg in installed_packages}
        for mod_name in list(sys.modules):
            head = mod_name.split(".", 1)[0].lower()
            if head in prefixes:
                sys.modules.pop(mod_name, None)
    _emit_status(
        "pip", args=args, installed=installed_packages, exit_code=returncode
    )


@line_magic("cd")
def _magic_cd(args: str) -> str:
    path = os.path.expanduser(args.strip()) or os.path.expanduser("~")
    os.chdir(path)
    cwd = os.getcwd()
    _emit_status("cd", path=cwd)
    return cwd


@line_magic("pwd")
def _magic_pwd(_args: str) -> str:
    cwd = os.getcwd()
    _emit_status("pwd", path=cwd)
    return cwd


@line_magic("ls")
def _magic_ls(args: str) -> list[str]:
    target = os.path.expanduser(args.strip()) or "."
    entries = sorted(os.listdir(target))
    _emit_status("ls", path=os.path.abspath(target), count=len(entries))
    return entries


@line_magic("env")
def _magic_env(args: str) -> Any:
    args = args.strip()
    if not args:
        return dict(sorted(os.environ.items()))
    if "=" in args:
        key, value = args.split("=", 1)
        os.environ[key.strip()] = value.strip()
        return value.strip()
    return os.environ.get(args)


@line_magic("set_env")
def _magic_set_env(args: str) -> str:
    parts = args.split(None, 1)
    if len(parts) != 2:
        raise ValueError("Usage: %set_env KEY VALUE")
    key, value = parts
    os.environ[key] = value
    return value


@line_magic("time")
def _magic_time(args: str) -> Any:
    start = time.perf_counter()
    result = eval(args, _STATE.user_ns)
    elapsed = time.perf_counter() - start
    sys.stdout.write(f"Wall time: {elapsed * 1000:.2f} ms\n")
    _emit_status("time", elapsed_ms=round(elapsed * 1000, 3))
    return result


@line_magic("timeit")
def _magic_timeit(args: str) -> None:
    import timeit as _timeit

    timer = _timeit.Timer(stmt=args, globals=_STATE.user_ns)
    iters, total = timer.autorange()
    per = total / iters
    sys.stdout.write(f"{iters} loops, best of 1: {per * 1e6:.2f} us per loop\n")
    _emit_status("timeit", loops=iters, total_ms=round(total * 1000, 3))


@line_magic("who")
def _magic_who(_args: str) -> list[str]:
    names = sorted(
        name
        for name, value in _STATE.user_ns.items()
        if not name.startswith("_")
        and not callable(value)
        or hasattr(value, "__class__")
    )
    return [n for n in names if not n.startswith("__")]


@line_magic("whos")
def _magic_whos(_args: str) -> list[tuple[str, str]]:
    rows = []
    for name in sorted(_STATE.user_ns):
        if name.startswith("__"):
            continue
        value = _STATE.user_ns[name]
        rows.append((name, type(value).__name__))
    return rows


@line_magic("reset")
def _magic_reset(_args: str) -> None:
    _STATE.user_ns.clear()
    _STATE.user_ns.update(
        {"__name__": "__main__", "__doc__": None, "__builtins__": builtins}
    )
    _install_builtins(_STATE.user_ns)
    _emit_status("reset")


@line_magic("load")
async def _magic_load(args: str) -> None:
    try:
        parts = shlex.split(args)
    except ValueError as exc:
        raise ValueError(f"Usage: %load <path> ({exc})") from exc
    if len(parts) != 1:
        raise ValueError("Usage: %load <path> (quote paths containing spaces)")
    path = Path(os.path.expanduser(parts[0])).resolve()
    source = path.read_text(encoding="utf-8")
    await _exec_source_async(
        transform_cell(source), _STATE.user_ns,
        filename=str(path), linecache_source=source,
    )


@line_magic("run")
def _magic_run(args: str) -> None:
    parts = shlex.split(args) if args else []
    if not parts:
        raise ValueError("Usage: %run <path>")
    target = os.path.expanduser(parts[0])
    saved_argv = sys.argv
    try:
        sys.argv = [target, *parts[1:]]
        result_ns = runpy.run_path(target, run_name="__main__")
    finally:
        sys.argv = saved_argv
    for name, value in result_ns.items():
        if name.startswith("__"):
            continue
        _STATE.user_ns[name] = value


def _resolve_bash() -> str:
    if os.name != "nt":
        return "/bin/bash"
    # Prefer Git Bash over WSL's System32 bash.exe, which runs inside a
    # separate Linux environment and does not share the Windows filesystem
    # layout or PATH.
    for env_var, suffix in (
        ("ProgramFiles", r"Git\bin\bash.exe"),
        ("ProgramFiles(x86)", r"Git\bin\bash.exe"),
        ("LOCALAPPDATA", r"Programs\Git\bin\bash.exe"),
    ):
        root = os.environ.get(env_var)
        if root:
            candidate = os.path.join(root, suffix)
            if os.path.isfile(candidate):
                return candidate
    found = shutil.which("bash")
    if found and "system32" not in found.lower():
        return found
    # WSL's System32 bash.exe runs in a separate Linux environment, so
    # silently falling back to it would execute the cell somewhere the user
    # did not intend; fail loudly instead.
    raise RuntimeError(
        "%%bash requires a POSIX bash, but none was found. "
        "Install Git for Windows or add a non-WSL bash to PATH."
    )


@cell_magic("bash")
def _magic_cell_bash(args: str, body: str) -> None:
    # Like IPython's %%bash the cell has no value: a returned status would be
    # displayed as the cell's result, a stray `0` after every run. A failure
    # is still reported, since a command can fail without printing anything.
    code = _run_shell_body(body, shell_arg=_resolve_bash())
    if code != 0:
        sys.stderr.write(f"%%bash: exit status {code}\n")


@cell_magic("capture")
def _magic_cell_capture(args: str, body: str) -> str:
    """Capture stdout/stderr of body; bind to ``args`` (a name) if provided."""
    captured = io.StringIO()
    saved_stdout, saved_stderr = sys.stdout, sys.stderr
    sys.stdout = sys.stderr = captured
    try:
        _exec_source(body, _STATE.user_ns)
    finally:
        sys.stdout, sys.stderr = saved_stdout, saved_stderr
    text = captured.getvalue()
    name = args.strip()
    if name:
        _STATE.user_ns[name] = text
    return text


@cell_magic("timeit")
def _magic_cell_timeit(args: str, body: str) -> None:
    import timeit as _timeit

    timer = _timeit.Timer(stmt=body, globals=_STATE.user_ns)
    iters, total = timer.autorange()
    per = total / iters
    sys.stdout.write(f"{iters} loops, best of 1: {per * 1e6:.2f} us per loop\n")
    _emit_status("timeit", loops=iters, total_ms=round(total * 1000, 3))


@cell_magic("writefile")
def _magic_cell_writefile(args: str, body: str) -> str:
    path = Path(os.path.expanduser(args.strip()))
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")
    _emit_status("writefile", path=str(path), bytes=len(body))
    return str(path)


def _run_shell_body(body: str, *, shell_arg: str) -> int:
    # stdin=DEVNULL: children must never read the host's NDJSON control
    # channel (a reading child would steal frames, and inheriting the pipe
    # deadlocks nested interpreters on Windows). fd 0 already points at
    # os.devnull; this stays explicit for when that redirect failed.
    proc = subprocess.Popen(
        [shell_arg, "-c", body],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    _stream_process_output(proc)
    proc.wait()
    return proc.returncode


def __omp_magic(name: str, args: str) -> Any:
    fn = _LINE_MAGICS.get(name)
    if fn is None:
        raise NameError(f"UsageError: Line magic function '%{name}' not found.")
    return fn(args)


async def __omp_magic_async(name: str, args: str) -> Any:
    result = __omp_magic(name, args)
    return await result if inspect.isawaitable(result) else result


def __omp_magic_cell(name: str, args: str, body: str) -> Any:
    fn = _CELL_MAGICS.get(name)
    if fn is None:
        raise NameError(f"UsageError: Cell magic function '%%{name}' not found.")
    return fn(args, body)


class _ShellResult(list):
    """Result of ``!cmd`` — list of stripped output lines."""

    def __init__(self, lines: list[str], returncode: int) -> None:
        super().__init__(lines)
        self.returncode = returncode

    @property
    def n(self) -> str:  # IPython compat
        return "\n".join(self)

    @property
    def s(self) -> str:  # IPython compat
        return " ".join(self)


def __omp_shell(cmd: str) -> _ShellResult:
    # stdin=DEVNULL: see _run_shell_body.
    proc = subprocess.Popen(
        cmd,
        shell=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    capture = _BoundedTextCapture(
        _SHELL_RESULT_CAPTURE_BYTES, _SHELL_OUTPUT_MAX_LINES, _process_output_encoding()
    )
    _stream_process_output(proc, capture.add)
    proc.wait()
    lines = [line for line in capture.text().splitlines()]
    return _ShellResult(lines, proc.returncode)


# ---------------------------------------------------------------------------
# Rich print: images and views for printed values
# ---------------------------------------------------------------------------
#
# `print` and the trailing-expression echo write plain text to stdout, which is
# all the model sees. Images additionally go out as `image` frames (model and
# user); data frames, Markdown objects, structures and strings holding a JSON
# object or array go out as `view` frames carrying the exact text they printed,
# which the host shows in place of that text.
#
# A view replaces a span of a line, so a print keeps only a view that ends its
# line alone (a label may lead it); one beside another view or before more text
# would tear the line apart. Each view names the print statement (`site`) that
# printed it. A short one-line structure is `small`: the host shows it only
# beside a full-size view of the same site, so a loop's values render alike.


_REAL_PRINT = builtins.print
_PLAIN_TEXT_TYPES = frozenset({str, int, float, complex, bool, bytes, type(None)})
# Structured values and JSON text printed on one line this short are small views.
_JSON_VIEW_MIN_CHARS = 80
# Small views a print site sends before it sends a full-size one; past that its values stay text.
_SMALL_VIEWS_PER_SITE = 64
# Blank to the end of the line: what may follow a view a print keeps.
_LINE_END_RE = re.compile(r"[ \t]*\r?\n")
# The host drops views whose JSON exceeds 32 KiB; don't build hopeless ones.
_JSON_VIEW_MAX_CHARS = 32 * 1024
_MAX_SAFE_JSON_INTEGER = (1 << 53) - 1
_JSON_TEXT_START_RE = re.compile(r"\s*[\[{]")
_ELLIPSIS = "\u2026"
# Polars' table defaults when its POLARS_FMT_* variables are unset.
_POLARS_DEFAULT_MAX_ROWS = 10
_POLARS_DEFAULT_MAX_COLS = 8
_POLARS_DEFAULT_STR_LEN = 30
_PANDAS_DIMENSIONS_RE = re.compile(r"\n\n\[\d+ rows x \d+ columns\]\Z")


def _flush_stdout_proxy(rid: str) -> None:
    stream = sys.stdout
    if isinstance(stream, _StreamProxy):
        stream.flush_rid(rid)


def _emit_view(text: str, view: dict, site: str | None, small: bool) -> None:
    """Emit a view of ``text``, which the cell already printed to stdout."""
    rid = _CURRENT_RID.get()
    if rid is None:
        return
    _flush_stdout_proxy(rid)
    frame = {"type": "view", "id": rid, "text": text, "view": view}
    if site is not None:
        frame["site"] = site
    if small:
        frame["small"] = True
    _emit(frame)


def _emit_image(image: dict) -> None:
    """Emit an image payload ``{mimeType, data(base64), detail?, url?, providerFile?, original?}``."""
    rid = _CURRENT_RID.get()
    if rid is None:
        return
    _flush_stdout_proxy(rid)
    _emit({"type": "image", "id": rid, "image": image})


def _image_base64(data: Any) -> str | None:
    if isinstance(data, (bytes, bytearray, memoryview)):
        return base64.b64encode(bytes(data)).decode("ascii") if data else None
    if isinstance(data, str):
        return data or None
    return None


def _image_payload(value: Any) -> dict | None:
    """Image payload of a ``{mimeType, data, detail?, url?, providerFile?, original?}`` dict."""
    if not isinstance(value, dict) or not isinstance(value.get("mimeType"), str):
        return None
    data = _image_base64(value.get("data"))
    if data is None:
        return None
    image = {"mimeType": value["mimeType"], "data": data}
    for key in ("detail", "url", "providerFile", "original"):
        if key in value:
            image[key] = value[key]
    return image


def _emit_image_dict(value: Any) -> bool:
    """Emit an image dict (prelude helper); returns whether it was a valid image."""
    image = _image_payload(value)
    if image is None:
        return False
    _emit_image(image)
    return True


def _omp_image(value: Any) -> dict | None:
    """Payload of an omp image dict ``{type: "image", mimeType, data, ...}``."""
    if isinstance(value, dict) and value.get("type") == "image":
        return _image_payload(value)
    return None


def _is_matplotlib_figure(value: Any) -> bool:
    figure_module = sys.modules.get("matplotlib.figure")
    figure_cls = getattr(figure_module, "Figure", None)
    if isinstance(figure_cls, type) and isinstance(value, figure_cls):
        return True

    value_type = type(value)
    return (
        value_type.__module__ == "matplotlib.figure" and value_type.__name__ == "Figure"
    )


def _png_payload(save: Callable[[io.BytesIO], Any]) -> dict:
    buf = io.BytesIO()
    save(buf)
    return {"mimeType": "image/png", "data": base64.b64encode(buf.getvalue()).decode("ascii")}


def _value_image(value: Any) -> dict | None:
    """Image for a matplotlib figure, PIL image or ``_repr_png_``/``_repr_jpeg_`` object."""
    if _is_matplotlib_figure(value):
        image = _png_payload(lambda buf: value.savefig(buf, format="png", bbox_inches="tight"))
        shown = _CURRENT_DISPLAYED_MATPLOTLIB_FIGURE_IDS.get()
        if shown is not None:
            shown.add(id(value))
        return image
    pil_image = getattr(sys.modules.get("PIL.Image"), "Image", None)
    if isinstance(pil_image, type) and isinstance(value, pil_image):
        try:
            return _png_payload(lambda buf: value.save(buf, format="PNG"))
        except Exception:
            pass  # e.g. a mode PNG can't store; PIL's own _repr_png_ may still convert
    for attr, mime in (("_repr_png_", "image/png"), ("_repr_jpeg_", "image/jpeg")):
        repr_fn = getattr(value, attr, None)
        if not callable(repr_fn):
            continue
        data = repr_fn()
        if isinstance(data, tuple):
            data = data[0] if data else None
        encoded = _image_base64(data)
        if encoded is not None:
            return {"mimeType": mime, "data": encoded}
    return None


def _markdown_source(value: Any) -> str | None:
    repr_fn = getattr(value, "_repr_markdown_", None)
    if not callable(repr_fn):
        return None
    data = repr_fn()
    if isinstance(data, tuple):
        data = data[0] if data else None
    return data if isinstance(data, str) else None


def _json_safe(value: Any, active: set[int] | None = None) -> Any:
    """JSON-safe copy: unsafe integers and non-finite floats become strings,
    other non-JSON leaves become ``str()``, and cycles are cut."""
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return str(value) if abs(value) > _MAX_SAFE_JSON_INTEGER else int(value)
    if isinstance(value, float):
        return float(value) if math.isfinite(value) else str(value)
    if isinstance(value, (dict, list, tuple)):
        if active is None:
            active = set()
        marker = id(value)
        if marker in active:
            return "{...}" if isinstance(value, dict) else "[...]"
        active.add(marker)
        try:
            if isinstance(value, dict):
                return {str(key): _json_safe(item, active) for key, item in value.items()}
            return [_json_safe(item, active) for item in value]
        finally:
            active.discard(marker)
    try:
        return str(value)
    except Exception:
        return f"<unprintable {type(value).__name__}>"


def _json_view(value: Any, text: str) -> dict | None:
    base = next((cls for cls in (dict, list, tuple) if isinstance(value, cls)), None)
    if base is None:
        return None
    # A subclass that customises its text (namedtuple, OrderedDict, ...) gets no
    # view: the view must show what the text shows.
    value_type = type(value)
    if value_type.__repr__ is not base.__repr__ or value_type.__str__ is not base.__str__:
        return None
    if len(text) > _JSON_VIEW_MAX_CHARS:
        return None
    return {"kind": "json", "value": _json_safe(value)}


def _json_text_view(value: str, text: str) -> dict | None:
    """JSON view of a string holding a JSON object or array; ``text`` is what it printed as."""
    if len(text) > _JSON_VIEW_MAX_CHARS or not _JSON_TEXT_START_RE.match(value):
        return None
    return {"kind": "json", "value": _json_safe(json.loads(value))}


def _module_instance(value: Any, module: Any, name: str) -> bool:
    cls = getattr(module, name, None)
    return isinstance(cls, type) and isinstance(value, cls)


def _table_view(
    heads: list[str],
    numeric: list[bool],
    columns: list[list[str]],
    row_split: int | None,
    col_split: int | None,
) -> dict | None:
    """Assemble a table view from column-major cells, eliding at the splits."""
    if not columns:
        return None
    if col_split is not None:
        heads.insert(col_split, _ELLIPSIS)
        numeric.insert(col_split, False)
        columns.insert(col_split, [_ELLIPSIS] * len(columns[0]))
    rows = [list(row) for row in zip(*columns)]
    if row_split is not None:
        rows.insert(row_split, [_ELLIPSIS] * len(columns))
    return {
        "kind": "table",
        "columns": [
            {"head": head, "numeric": True} if is_numeric else {"head": head}
            for head, is_numeric in zip(heads, numeric)
        ],
        "rows": rows,
    }


def _split_positions(count: int, split: tuple[int, int] | None) -> list[int]:
    if split is None:
        return list(range(count))
    head, tail = split
    return list(range(min(head, count))) + list(range(max(count - tail, head), count))


def _label_text(label: Any) -> str:
    if isinstance(label, tuple):
        return " / ".join(str(part) for part in label)
    return str(label)


def _pandas_numeric(pd: Any, dtype: Any) -> bool:
    types = pd.api.types
    return bool(types.is_numeric_dtype(dtype) and not types.is_bool_dtype(dtype))


def _pandas_cells(series: Any) -> list[str]:
    """Display strings for a pandas Series' values, as its own repr formats them."""
    count = len(series)
    lines = series.to_string(index=False).split("\n") if count else []
    if len(lines) != count:
        lines = [str(item) for item in series.tolist()]
    return [line.strip() for line in lines]


def _pandas_frame_rows(count: int, max_rows: Any, min_rows: Any) -> tuple[int, int] | None:
    """(head, tail) rows DataFrame.to_string shows, or None when all show."""
    fitted = max_rows
    if fitted and count > fitted and min_rows:
        fitted = min(min_rows, fitted)
    if not (fitted and count > fitted):
        return None
    half = fitted // 2
    return (half, half) if half >= 1 else (max_rows, 0)


def _pandas_frame_columns(
    pd: Any, frame: Any, text: str, render_rows: tuple[Any, Any]
) -> tuple[int, int] | None | bool:
    """(left, right) columns the repr shows, None when all show, False when unknown."""
    count = len(frame.columns)
    max_cols = pd.get_option("display.max_columns")
    if max_cols is None:
        return None
    if max_cols > 0:
        if count <= max_cols:
            return None
        half = max_cols // 2
        return (half, half) if half >= 1 else (max_cols, 0)
    # display.max_columns == 0: pandas fits the frame to the terminal width.
    width = shutil.get_terminal_size().columns
    if not pd.get_option("display.expand_frame_repr"):
        return (width // 2, width // 2) if count > width else None
    # Fitting drops middle columns by their rendered widths, then shows the
    # first and last `h`. Find `h` by rendering: widths grow with `h`, and the
    # final comparison confirms the match.
    max_rows, min_rows = render_rows
    table = _PANDAS_DIMENSIONS_RE.sub("", text)

    def render(max_cols_shown: int | None) -> str:
        return frame.to_string(
            max_rows=max_rows,
            min_rows=min_rows,
            max_cols=max_cols_shown,
            max_colwidth=pd.get_option("display.max_colwidth"),
            show_dimensions=False,
            line_width=None,
        )

    def line_width(rendered: str) -> int:
        return max(len(line) for line in rendered.split("\n"))

    if render(None) == table:
        return None
    target = line_width(table)
    low, high = 1, (count - 1) // 2
    if high < low:
        return False
    while low < high:
        mid = (low + high + 1) // 2
        if line_width(render(2 * mid)) <= target:
            low = mid
        else:
            high = mid - 1
    return (low, low) if render(2 * low) == table else False


def _pandas_index_columns(pd: Any, index: Any) -> tuple[list[str], list[bool], list[list[str]]]:
    heads: list[str] = []
    numeric: list[bool] = []
    columns: list[list[str]] = []
    for level, name in enumerate(index.names):
        values = index.get_level_values(level)
        heads.append("" if name is None else str(name))
        numeric.append(_pandas_numeric(pd, values.dtype))
        columns.append(_pandas_cells(values.to_series()))
    return heads, numeric, columns


def _pandas_frame_view(pd: Any, frame: Any, text: str) -> dict | None:
    if frame.empty or text.startswith("<class "):  # empty or `display.large_repr = "info"`
        return None
    max_rows = pd.get_option("display.max_rows")
    min_rows = pd.get_option("display.min_rows")
    if max_rows == 0:
        # Terminal-height mode: rows left after header, dots, prompt and dimensions.
        height = shutil.get_terminal_size().lines
        max_rows = height - (6 if pd.get_option("display.show_dimensions") else 3)
        min_rows = None
    row_split = _pandas_frame_rows(len(frame), max_rows, min_rows)
    col_split = _pandas_frame_columns(pd, frame, text, (max_rows, min_rows))
    if col_split is False:
        return None
    shown = frame.iloc[
        _split_positions(len(frame), row_split),
        _split_positions(len(frame.columns), col_split),
    ]
    heads, numeric, columns = _pandas_index_columns(pd, shown.index)
    index_count = len(heads)
    for position, label in enumerate(shown.columns):
        series = shown.iloc[:, position]
        heads.append(_label_text(label))
        numeric.append(_pandas_numeric(pd, series.dtype))
        columns.append(_pandas_cells(series))
    return _table_view(
        heads,
        numeric,
        columns,
        None if row_split is None else min(row_split[0], len(frame)),
        None if col_split is None else index_count + min(col_split[0], len(frame.columns)),
    )


def _pandas_series_view(pd: Any, series: Any) -> dict | None:
    count = len(series)
    if count == 0:
        return None
    max_rows = pd.get_option("display.max_rows")
    min_rows = pd.get_option("display.min_rows")
    if max_rows == 0:
        max_rows = min_rows = shutil.get_terminal_size().lines
    row_split = None
    if max_rows and count > max_rows:
        fitted = min(min_rows, max_rows) if min_rows else max_rows
        row_split = (1, 0) if fitted == 1 else (fitted // 2, fitted // 2)
    shown = series.iloc[_split_positions(count, row_split)]
    heads, numeric, columns = _pandas_index_columns(pd, shown.index)
    heads.append("" if series.name is None else _label_text(series.name))
    numeric.append(_pandas_numeric(pd, series.dtype))
    columns.append(_pandas_cells(shown))
    return _table_view(heads, numeric, columns, None if row_split is None else row_split[0], None)


def _polars_limit(name: str, default: int) -> int:
    try:
        return int(os.environ[name])
    except (KeyError, ValueError):
        return default


def _polars_split(count: int, limit: int) -> tuple[int, int] | None:
    if limit < 0 or count <= limit:
        return None
    return (limit + 1) // 2, limit // 2


def _polars_cell(value: Any, str_len: int) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return value if len(value) <= str_len else value[:str_len] + _ELLIPSIS
    return str(value)


def _polars_view(pl: Any, value: Any) -> dict | None:
    if _module_instance(value, pl, "DataFrame"):
        names = list(value.columns)
        col_split = _polars_split(len(names), _polars_limit("POLARS_FMT_MAX_COLS", _POLARS_DEFAULT_MAX_COLS))
        series_list = [value.get_column(names[i]) for i in _split_positions(len(names), col_split)]
        count = value.height
    elif _module_instance(value, pl, "Series"):
        col_split = None
        series_list = [value]
        count = len(value)
    else:
        return None
    row_split = _polars_split(count, _polars_limit("POLARS_FMT_MAX_ROWS", _POLARS_DEFAULT_MAX_ROWS))
    str_len = _polars_limit("POLARS_FMT_STR_LEN", _POLARS_DEFAULT_STR_LEN)
    heads: list[str] = []
    numeric: list[bool] = []
    columns: list[list[str]] = []
    for series in series_list:
        if row_split is None:
            items = series.to_list()
        else:
            items = series.head(row_split[0]).to_list() + series.tail(row_split[1]).to_list()
        heads.append(str(series.name))
        numeric.append(bool(series.dtype.is_numeric()))
        columns.append([_polars_cell(item, str_len) for item in items])
    return _table_view(
        heads,
        numeric,
        columns,
        None if row_split is None else row_split[0],
        None if col_split is None else col_split[0],
    )


def _data_view(value: Any, text: str) -> dict | None:
    """Table view for a pandas/polars frame or series, else a JSON view for large structures."""
    pd = sys.modules.get("pandas")
    if pd is not None:
        if _module_instance(value, pd, "DataFrame"):
            return _pandas_frame_view(pd, value, text)
        if _module_instance(value, pd, "Series"):
            return _pandas_series_view(pd, value)
    pl = sys.modules.get("polars")
    if pl is not None:
        view = _polars_view(pl, value)
        if view is not None:
            return view
    return _json_view(value, text)


def _guarded(fn: Callable[..., Any], *args: Any) -> Any:
    """Classification never breaks a print: a failing probe means "not rich"."""
    try:
        return fn(*args)
    except Exception:
        return None


def _rich_value(value: Any, to_text: Callable[[Any], str]) -> tuple[str, list[tuple[str, dict]]]:
    """The text ``value`` contributes to the output, plus its images and views."""
    if type(value) is str:
        text = to_text(value)
        view = _guarded(_json_text_view, value, text)
        return text, [] if view is None else [("view", view)]
    if type(value) in _PLAIN_TEXT_TYPES:
        return to_text(value), []
    image = _omp_image(value)
    if image is not None:
        return f"<image {image['mimeType']}>", [("image", image)]
    if not isinstance(value, type):
        image = _guarded(_value_image, value)
        if image is not None:
            return to_text(value), [("image", image)]
        markdown = _guarded(_markdown_source, value)
        if markdown is not None:
            return markdown, [("view", {"kind": "markdown", "text": markdown})]
    text = to_text(value)
    view = _guarded(_data_view, value, text)
    return text, [] if view is None else [("view", view)]


def _emit_rich(text: str, parts: list[tuple[str, dict]], site: str | None = None) -> None:
    """Emit ``text``'s images and views; small views only from a ``site`` within its allowance."""
    sites = _CURRENT_VIEW_SITES.get()
    for kind, payload in parts:
        if kind == "image":
            _emit_image(payload)
            continue
        small = payload["kind"] == "json" and len(text) <= _JSON_VIEW_MIN_CHARS and "\n" not in text
        if site is not None and sites is not None:
            if not small:
                sites[site] = -1
            else:
                sent = sites.get(site, 0)
                if sent >= _SMALL_VIEWS_PER_SITE:
                    continue
                if sent >= 0:
                    sites[site] = sent + 1
        elif small:
            continue
        _emit_view(text, payload, site, small)


def _whole_line_views(rendered: list[tuple[str, list[tuple[str, dict]]]], sep: str, end: str) -> list[bool]:
    """Whether each printed argument keeps its view: only one ending its line alone, a label before it."""
    line = sep.join(text for text, _ in rendered) + end
    keep: list[bool] = []
    start = 0
    last_view_stop = -1
    for text, parts in rendered:
        stop = start + len(text)
        if any(kind == "view" for kind, _ in parts):
            line_start = line.rfind("\n", 0, start) + 1
            keep.append(last_view_stop < line_start and _LINE_END_RE.match(line, stop) is not None)
            last_view_stop = stop
        else:
            keep.append(False)
        start = stop + len(sep)
    return keep


def _is_cell_stdout(stream: Any) -> bool:
    return (
        isinstance(stream, _StreamProxy)
        and stream._kind == "stdout"
        and _CURRENT_RID.get() is not None
    )


@functools.wraps(_REAL_PRINT)
def _rich_print(
    *args: Any,
    sep: str | None = " ",
    end: str | None = "\n",
    file: Any = None,
    flush: bool = False,
) -> None:
    if not _is_cell_stdout(sys.stdout if file is None else file):
        _REAL_PRINT(*args, sep=sep, end=end, file=file, flush=flush)
        return
    rendered = [_rich_value(arg, str) for arg in args]
    _REAL_PRINT(*(text for text, _ in rendered), sep=sep, end=end, file=file, flush=flush)
    keep = _whole_line_views(rendered, " " if sep is None else sep, "\n" if end is None else end)
    caller = sys._getframe(1)
    site = f"{caller.f_code.co_filename}:{caller.f_lineno}"
    for (text, parts), whole in zip(rendered, keep):
        _emit_rich(text, parts if whole else [part for part in parts if part[0] == "image"], site)


builtins.print = _rich_print


def _skip_echo(value: Any) -> Any:
    """Return ``value``, kept out of this run's trailing-expression echo."""
    skips = _CURRENT_ECHO_SKIPS.get()
    if skips is not None:
        skips.append(value)
    return value


def _echo_value(value: Any) -> None:
    """Echo a cell's trailing value like printing its repr, unless a helper kept it out."""
    if any(value is skipped for skipped in _CURRENT_ECHO_SKIPS.get() or ()):
        return
    text, parts = _rich_value(value, repr)
    stream = sys.stdout
    stream.write(f"{text}\n")
    if _is_cell_stdout(stream):
        _emit_rich(text, parts)


# ---------------------------------------------------------------------------
# Matplotlib post-cell flush
# ---------------------------------------------------------------------------


def _flush_matplotlib_figures() -> None:
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return
    try:
        fignums = list(plt.get_fignums())
    except Exception:
        return
    for num in fignums:
        try:
            fig = plt.figure(num)
            if id(fig) in (_CURRENT_DISPLAYED_MATPLOTLIB_FIGURE_IDS.get() or set()):
                plt.close(fig)
                continue
            _emit_image(
                _png_payload(lambda buf: fig.savefig(buf, format="png", bbox_inches="tight"))
            )
            plt.close(fig)
        except Exception:
            continue


# Force a non-interactive backend before user code imports matplotlib. Set as
# environ default so the user can still override it explicitly.
os.environ.setdefault("MPLBACKEND", "Agg")


# ---------------------------------------------------------------------------
# Builtin injection
# ---------------------------------------------------------------------------


# Genuine prelude helpers that are synchronous in Python but awaited in JS,
# keyed by name. Models carry `await sh(...)` across languages; awaiting the
# plain return value raises TypeError after the cell's earlier statements ran,
# so `_compile_source` drops that `await` while the name binds the helper.
_SYNC_HELPERS: dict[str, Callable[..., Any]] = {}


def _register_sync_helpers(*helpers: Callable[..., Any]) -> None:
    """Prelude hook: record the helpers `_compile_source` may un-await."""
    for helper in helpers:
        _SYNC_HELPERS[helper.__name__] = helper


# Blocking helpers paired with an async twin whose bridge round trip runs off
# the kernel loop. `_compile_source` rewrites `wait(...)` and `await wait(...)`
# to dispatch through the twin only while the runtime binding is still that
# helper.
_OFFLOADED_HELPERS: dict[str, tuple[Callable[..., Any], Callable[..., Any]]] = {}


def _register_offloaded_helpers(*helpers: tuple[Callable[..., Any], Callable[..., Any]]) -> None:
    """Prelude hook: record ``(sync_fn, async_fn)`` pairs for `_compile_source`."""
    for sync_fn, async_fn in helpers:
        _OFFLOADED_HELPERS[sync_fn.__name__] = (sync_fn, async_fn)


async def __omp_offload__(name: str, fn: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Any:
    """Run a registered helper's async twin while ``fn`` still binds it."""
    entry = _OFFLOADED_HELPERS.get(name)
    if entry is not None and fn is entry[0]:
        return await entry[1](*args, **kwargs)
    return fn(*args, **kwargs)


async def __omp_offload_await__(
    name: str, fn: Callable[..., Any], /, *args: Any, **kwargs: Any
) -> Any:
    """Await a registered helper's async twin, or await a rebound callable's result."""
    entry = _OFFLOADED_HELPERS.get(name)
    if entry is not None and fn is entry[0]:
        return await entry[1](*args, **kwargs)
    return await fn(*args, **kwargs)


def _current_run_id() -> str | None:
    """The executing cell or tool call a bridge call belongs to, if any.

    A task keeps the id of the cell that started it after that cell ended. Plain
    threads (ThreadPoolExecutor) do not inherit the ContextVar: fall back to the
    request currently executing, the same target fd-1 capture uses.
    """
    rid = _CURRENT_RID.get()
    if rid is None:
        return _STATE.capture_rid
    return rid if rid in _STATE.executing_tasks or rid in _TOOL_CALLS else None


def _install_builtins(ns: dict) -> None:
    ns["__omp_emit_status"] = _emit_status
    ns["__omp_register_sync_helpers"] = _register_sync_helpers
    ns["__omp_register_offloaded_helpers"] = _register_offloaded_helpers
    ns["__omp_offload__"] = __omp_offload__
    ns["__omp_offload_await__"] = __omp_offload_await__
    ns["__omp_emit_image"] = _emit_image_dict
    ns["__omp_magic"] = __omp_magic
    ns["__omp_magic_async"] = __omp_magic_async
    ns["__omp_magic_cell"] = __omp_magic_cell
    ns["__omp_shell"] = __omp_shell
    ns["__omp_current_run_id__"] = _current_run_id
    ns["__omp_skip_echo__"] = _skip_echo


_install_builtins(_STATE.user_ns)


# ---------------------------------------------------------------------------
# Source execution (split last expression for the echo)
# ---------------------------------------------------------------------------


_TLA_FLAG = getattr(ast, "PyCF_ALLOW_TOP_LEVEL_AWAIT", 0x2000)


def _await_sync(coro) -> Any:
    try:
        running_loop = asyncio.get_running_loop()
    except RuntimeError:
        running_loop = None
    if running_loop is not None and running_loop.is_running():
        raise RuntimeError(
            "top-level await is not supported from synchronous magic execution"
        )
    return asyncio.run(coro)


def _run_compiled_sync(code, ns: dict, *, want_value: bool) -> Any:
    """Synchronous execution path used by nested magic helpers."""
    if code.co_flags & inspect.CO_COROUTINE:
        result = _await_sync(eval(code, ns))
        return result if want_value else None
    if want_value:
        return eval(code, ns)
    exec(code, ns)
    return None


async def _run_compiled_async(code, ns: dict, *, want_value: bool) -> Any:
    """Execute a code object in the persistent event loop.

    Coroutine code is awaited in this task so top-level ``await`` interleaves
    with sibling requests. Plain statement/expression code runs on the main
    runner thread so SIGINT can interrupt it reliably.
    """
    if code.co_flags & inspect.CO_COROUTINE:
        result = await eval(code, ns)
        return result if want_value else None
    if want_value:
        return eval(code, ns)
    exec(code, ns)
    return None



def _cell_bound_names(module: ast.Module) -> set[str]:
    """Names the cell may bind in any scope; `*` when it star-imports."""
    names: set[str] = set()
    for node in ast.walk(module):
        if isinstance(node, ast.Name):
            if isinstance(node.ctx, (ast.Store, ast.Del)):
                names.add(node.id)
        elif isinstance(node, ast.alias):
            names.add(node.asname or node.name.partition(".")[0])
        elif isinstance(node, ast.arg):
            names.add(node.arg)
        else:
            # defs, classes, `except ... as`, match captures and `**rest`
            for attr in ("name", "rest"):
                value = getattr(node, attr, None)
                if isinstance(value, str):
                    names.add(value)
    return names

class _SyncHelperAwaitStripper(ast.NodeTransformer):
    """Rewrite `await helper(...)` to `helper(...)` for the given helper names."""

    def __init__(self, names: frozenset[str]) -> None:
        self._names = names

    def visit_Await(self, node: ast.Await) -> ast.AST:
        self.generic_visit(node)
        call = node.value
        if isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id in self._names:
            return call
        return node


class _OffloadedHelperRewriter(ast.NodeTransformer):
    """Dispatch registered helpers through their async twins off the kernel loop.

    `await wait(...)` becomes `await __omp_offload_await__("wait", wait, ...)`.
    In a cell (``insert``), a bare `wait(...)` becomes
    `await __omp_offload__("wait", wait, ...)` where an await is legal, so the
    documented sync call yields too. Both helpers check the runtime binding so
    rebound functions keep normal caller-thread semantics. A sync function,
    class body, or comprehension keeps the bare call: inserting `await` there
    is a syntax error, and a sync magic (``%%capture``) compiles with
    ``insert`` off so a stray `await` is dropped instead.
    """

    def __init__(self, names: frozenset[str], *, insert: bool) -> None:
        self._names = names
        self._insert = insert
        self._async = True  # module body allows top-level await
        self._comprehension = 0

    def visit_FunctionDef(self, node: ast.FunctionDef) -> ast.AST:
        return self._function_scope(node, body_async=False)

    def visit_Lambda(self, node: ast.Lambda) -> ast.AST:
        node.args = self.visit(node.args)
        node.body = self._body_in_scope(node.body, body_async=False)
        return node

    def visit_ClassDef(self, node: ast.ClassDef) -> ast.AST:
        node.decorator_list = [self.visit(item) for item in node.decorator_list]
        node.bases = [self.visit(item) for item in node.bases]
        node.keywords = [self.visit(item) for item in node.keywords]
        node.body = self._body_in_scope(node.body, body_async=False)
        return node

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> ast.AST:
        return self._function_scope(node, body_async=True)

    def visit_ListComp(self, node: ast.ListComp) -> ast.AST:
        return self._comprehension_scope(node)

    def visit_SetComp(self, node: ast.SetComp) -> ast.AST:
        return self._comprehension_scope(node)

    def visit_DictComp(self, node: ast.DictComp) -> ast.AST:
        return self._comprehension_scope(node)

    def visit_GeneratorExp(self, node: ast.GeneratorExp) -> ast.AST:
        return self._comprehension_scope(node)

    def _function_scope(
        self, node: ast.FunctionDef | ast.AsyncFunctionDef, *, body_async: bool
    ) -> ast.AST:
        node.decorator_list = [self.visit(item) for item in node.decorator_list]
        node.args = self.visit(node.args)
        if node.returns is not None:
            node.returns = self.visit(node.returns)
        node.body = self._body_in_scope(node.body, body_async=body_async)
        return node

    def _body_in_scope(self, body: Any, *, body_async: bool) -> Any:
        prev_async = self._async
        prev_comp = self._comprehension
        self._async = body_async
        self._comprehension = 0
        try:
            if isinstance(body, list):
                return [self.visit(stmt) for stmt in body]
            return self.visit(body)
        finally:
            self._async = prev_async
            self._comprehension = prev_comp

    def _comprehension_scope(self, node: ast.AST) -> ast.AST:
        self._comprehension += 1
        try:
            self.generic_visit(node)
        finally:
            self._comprehension -= 1
        return node

    def _can_insert(self) -> bool:
        return self._insert and self._async and self._comprehension == 0

    def _as_offloaded_call(self, node: ast.AST) -> tuple[ast.Call, str] | None:
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id in self._names
        ):
            return node, node.func.id
        return None

    def _offload_call(self, call: ast.Call, name: str, *, awaited: bool) -> ast.Await:
        helper = "__omp_offload_await__" if awaited else "__omp_offload__"
        offload = ast.Call(
            func=ast.Name(id=helper, ctx=ast.Load()),
            args=[
                ast.Constant(value=name),
                ast.Name(id=name, ctx=ast.Load()),
                *call.args,
            ],
            keywords=list(call.keywords),
        )
        ast.copy_location(offload, call)
        return ast.copy_location(ast.Await(value=offload), call)

    def visit_Await(self, node: ast.Await) -> ast.AST:
        matched = self._as_offloaded_call(node.value)
        if matched is None:
            return self.generic_visit(node)
        call, name = matched
        call.args = [self.visit(arg) for arg in call.args]
        call.keywords = [self.visit(kw) for kw in call.keywords]
        if self._insert and self._async:
            return self._offload_call(call, name, awaited=True)
        # Sync scope, or a sync magic: drop the stray await so the call still runs.
        return call

    def visit_Call(self, node: ast.Call) -> ast.AST:
        self.generic_visit(node)
        if not self._can_insert():
            return node
        matched = self._as_offloaded_call(node)
        if matched is None:
            return node
        call, name = matched
        return self._offload_call(call, name, awaited=False)


def _compile_source(
    source: str, ns: dict, filename: str = "<cell>", *, yield_blocking: bool = False
) -> tuple[Any, Any | None, bool]:
    module = ast.parse(source, filename, "exec")
    bound = _cell_bound_names(module)
    # A name the cell may rebind keeps its `await`: the binding at run time
    # could be async.
    if "*" not in bound:
        sync = frozenset(
            name
            for name, helper in _SYNC_HELPERS.items()
            if name not in bound and ns.get(name) is helper
        )
        offload = frozenset(
            name
            for name, (helper, _async_helper) in _OFFLOADED_HELPERS.items()
            if name not in bound and ns.get(name) is helper
        )
        if sync:
            module = _SyncHelperAwaitStripper(sync).visit(module)
        if offload:
            module = _OffloadedHelperRewriter(offload, insert=yield_blocking).visit(module)
    ast.fix_missing_locations(module)
    if not module.body:
        return None, None, False

    last = module.body[-1]
    if isinstance(last, ast.Expr):
        body_module = ast.Module(body=module.body[:-1], type_ignores=[])
        expr_module = ast.Expression(body=last.value)
        ast.copy_location(expr_module, last)
        body_code = compile(body_module, filename, "exec", flags=_TLA_FLAG)
        expr_code = compile(expr_module, filename, "eval", flags=_TLA_FLAG)
        return body_code, expr_code, True

    return compile(module, filename, "exec", flags=_TLA_FLAG), None, False


def _prepare_file_source(
    source: str, ns: dict, filename: str, linecache_source: str | None
) -> None:
    display_source = source if linecache_source is None else linecache_source
    lines = display_source.splitlines(keepends=True)
    if display_source and (not lines or not lines[-1].endswith(("\n", "\r"))):
        lines[-1] += "\n"
    linecache.cache[filename] = (len(display_source), None, lines, filename)
    if not (filename.startswith("<") and filename.endswith(">")):
        ns["__file__"] = filename
        script_dir = os.path.dirname(filename)
        if script_dir:
            try:
                sys.path.remove(script_dir)
            except ValueError:
                pass
            sys.path.insert(0, script_dir)


def _exec_source(source: str, ns: dict) -> None:
    """Synchronous source execution for legacy magic helpers."""
    body_code, expr_code, has_expr = _compile_source(source, ns)
    if body_code is None:
        return
    _run_compiled_sync(body_code, ns, want_value=False)
    if has_expr and expr_code is not None:
        value = _run_compiled_sync(expr_code, ns, want_value=True)
        if value is not None:
            _echo_value(value)


async def _exec_source_async(
    source: str,
    ns: dict,
    *,
    filename: str = "<cell>",
    linecache_source: str | None = None,
) -> None:
    """Compile + execute ``source``; if the last node is an expression, echo
    its value like ``print(repr(value))`` (with the same images and views).
    Top-level ``await`` / ``async for`` / ``async with`` is permitted; awaited
    regions yield to other requests in the runner's persistent event loop."""
    body_code, expr_code, has_expr = _compile_source(source, ns, filename, yield_blocking=True)
    _prepare_file_source(source, ns, filename, linecache_source)
    if body_code is None:
        return
    await _run_compiled_async(body_code, ns, want_value=False)
    if has_expr and expr_code is not None:
        value = await _run_compiled_async(expr_code, ns, want_value=True)
        if value is not None:
            _echo_value(value)


# ---------------------------------------------------------------------------
# asyncio.run from cells
# ---------------------------------------------------------------------------


_STDLIB_ASYNCIO_RUN = asyncio.run
# Its keyword arguments: ``debug``, and from Python 3.12 ``loop_factory``.
_ASYNCIO_RUN_KEYWORDS = frozenset(inspect.signature(_STDLIB_ASYNCIO_RUN).parameters) - {"main"}
# From Python 3.14 the stdlib takes any awaitable, before only coroutines.
_ASYNCIO_RUN_TAKES_AWAITABLES = sys.version_info >= (3, 14)
# A blocking wait wakes for SIGINT on POSIX but not on Windows, where the
# interrupt handler runs only once the main thread executes bytecode again.
_ASYNCIO_RUN_POLL_SECONDS = 0.1 if os.name == "nt" else None
# How long an interrupted call may go on running its coroutine before
# KeyboardInterrupt is raised in its worker, and again after each further such
# wait. The host ends the kernel when a cell has not settled 5 s after its
# interrupt.
_ASYNCIO_RUN_STOP_SECONDS = 1.0

if sys.version_info >= (3, 11):
    _AsyncioRunner = asyncio.Runner
else:

    class _AsyncioRunner:
        """``asyncio.Runner`` for Python 3.9 and 3.10: their ``asyncio.run`` in two halves."""

        def __init__(self, *, debug: bool | None = None) -> None:
            self._debug = debug
            self._loop: asyncio.AbstractEventLoop | None = None

        def run(self, main: Any) -> Any:
            self._loop = asyncio.new_event_loop()
            asyncio.set_event_loop(self._loop)
            if self._debug is not None:
                self._loop.set_debug(self._debug)
            return self._loop.run_until_complete(main)

        def close(self) -> None:
            loop = self._loop
            if loop is None:
                return
            try:
                asyncio.runners._cancel_all_tasks(loop)  # the helper their asyncio.run calls
                loop.run_until_complete(loop.shutdown_asyncgens())
                loop.run_until_complete(loop.shutdown_default_executor())
            finally:
                asyncio.set_event_loop(None)
                loop.close()


def _set_async_exc(thread: int, exc: type[BaseException] | None) -> None:
    """Raise ``exc`` in ``thread`` when it next runs bytecode; ``None`` drops one not raised yet."""
    try:
        import ctypes

        set_async_exc = ctypes.pythonapi.PyThreadState_SetAsyncExc
    except (ImportError, AttributeError):
        return  # not CPython: the host ends the kernel if the call never stops
    set_async_exc(ctypes.c_ulong(thread), None if exc is None else ctypes.py_object(exc))


def _call_soon_in(loop: asyncio.AbstractEventLoop, callback: Callable[[], Any]) -> None:
    try:
        loop.call_soon_threadsafe(callback)
    except RuntimeError:
        pass  # the worker loop already closed


class _OffloadedAsyncioRun:
    """One ``asyncio.run`` call a cell made, run by a worker thread.

    The cell waits on ``done``, not on the thread: an interrupted
    ``Thread.join`` can mark a live thread stopped (CPython before 3.13).
    """

    __slots__ = (
        "main",
        "kwargs",
        "tracked",
        "lock",
        "done",
        "started",
        "cancelled",
        "thread",
        "raised",
        "task",
        "result",
        "error",
    )

    def __init__(self, main: Any, kwargs: dict) -> None:
        self.main = main
        self.kwargs = kwargs
        # ``call`` runs what the stdlib accepts itself, so an interrupt can
        # stop it; anything else meets the stdlib's own validation.
        self.tracked = kwargs.keys() <= _ASYNCIO_RUN_KEYWORDS and (
            asyncio.iscoroutine(main) or (_ASYNCIO_RUN_TAKES_AWAITABLES and inspect.isawaitable(main))
        )
        self.lock = threading.Lock()
        self.done = threading.Event()
        self.started = False  # the worker took the call: an interrupted cell waits for ``done``
        self.cancelled = False  # the cell was interrupted
        self.thread: int | None = None  # the worker, while ``track`` awaits ``main``
        self.raised = False  # ``interrupt`` raised KeyboardInterrupt in the worker
        self.task: asyncio.Task | None = None  # the worker loop's main task
        self.result: Any = None
        self.error: BaseException | None = None

    def run(self, context: contextvars.Context) -> None:
        """Worker thread body: the call, in the cell's context."""
        try:
            with self.lock:
                if self.cancelled:
                    return  # interrupted before the worker started: ``stop`` closed ``main``
                self.started = True
            self.result = context.run(self.call)
        except BaseException as exc:  # noqa: BLE001 - re-raised in the waiting cell
            self.error = exc
        finally:
            # ``call`` leaves no KeyboardInterrupt from ``interrupt`` pending.
            self.done.set()

    def call(self) -> Any:
        """The stdlib ``asyncio.run`` in its two halves; ``interrupt`` reaches the first only.

        The second cleans up after the coroutine: it cancels leftover tasks,
        closes async generators and waits for the default executor's jobs. No
        interrupt cuts it short, so an interrupted call returns only once no
        job it started runs.
        """
        if not self.tracked:
            return _STDLIB_ASYNCIO_RUN(self.main, **self.kwargs)  # which rejects it, running nothing
        runner = _AsyncioRunner(**self.kwargs)
        try:
            return runner.run(self.track())
        finally:
            self.end_interrupts()
            runner.close()

    async def track(self) -> Any:
        """Await ``main`` as the worker loop's main task; ``interrupt`` reaches the worker only meanwhile."""
        with self.lock:
            if self.cancelled:
                self.close_main()
                raise asyncio.CancelledError
            self.task = asyncio.current_task()
            self.thread = threading.get_ident()
        try:
            return await self.main
        finally:
            # Before the task completes: a KeyboardInterrupt landing in the loop after that would
            # leave the task's loop.stop() callback queued, and the cleanup would run it.
            self.end_interrupts()

    def end_interrupts(self) -> None:
        """Keep ``interrupt`` from the worker, dropping a KeyboardInterrupt it raised that has not landed.

        One that lands while this runs is dropped too: the call already ends, and the waiting cell
        raises its own KeyboardInterrupt.
        """
        while True:
            try:
                with self.lock:
                    self.thread = None
                    if self.raised:
                        _set_async_exc(threading.get_ident(), None)
                return
            except KeyboardInterrupt:
                pass

    def close_main(self) -> None:
        """Close ``main`` once it can no longer run, sparing a never-awaited warning."""
        if asyncio.iscoroutine(self.main):
            self.main.close()

    def stop(self) -> None:
        """Stop the call for an interrupt of the cell; returns once none of it runs.

        Cancels the coroutine, then, while the worker still runs it, raises
        ``KeyboardInterrupt`` in the worker every ``_ASYNCIO_RUN_STOP_SECONDS``
        and at once on each further interrupt, as repeated Ctrl+C would in a
        script: a cancellation never reaches code that does not yield to the
        loop. The cleanup after the coroutine is never interrupted, so this
        also waits for the jobs it started on the default executor; the host
        bounds that wait by ending the kernel 5 s after the interrupt.
        """
        # Every step repeats safely, so a further interrupt landing anywhere restarts it without grace.
        deadline: float | None = None
        while True:
            try:
                with self.lock:
                    self.cancelled = True
                    started = self.started
                    task = self.task
                if not started:
                    # The worker, if it ever runs, sees ``cancelled`` and returns without running ``main``.
                    self.close_main()
                    return
                if deadline is None:
                    if task is not None:  # else ``track`` sees ``cancelled`` before awaiting
                        _call_soon_in(task.get_loop(), task.cancel)
                    deadline = time.monotonic() + _ASYNCIO_RUN_STOP_SECONDS
                while not self.done.wait(deadline - time.monotonic()):
                    self.interrupt()
                    deadline = time.monotonic() + _ASYNCIO_RUN_STOP_SECONDS
                return
            except BaseException:  # noqa: BLE001 - interrupted again: no more grace
                deadline = 0.0

    def interrupt(self) -> None:
        """Raise ``KeyboardInterrupt`` in the worker while it runs the coroutine, never in the cleanup."""
        with self.lock:
            if self.thread is None:
                return
            # Raised under the lock, so ``end_interrupts`` can drop it if it has not landed.
            _set_async_exc(self.thread, KeyboardInterrupt)
            self.raised = True
            task = self.task
        if task is not None:
            # It lands only once the worker runs bytecode: wake the loop from a long select().
            _call_soon_in(task.get_loop(), lambda: None)


@functools.wraps(_STDLIB_ASYNCIO_RUN)
def _asyncio_run(main: Any, **kwargs: Any) -> Any:
    """``asyncio.run`` that also works in a cell.

    Cells run on the kernel's event loop, where the stdlib ``asyncio.run``
    refuses to start. Called there, this does what the stdlib ``asyncio.run``
    does (a fresh loop; leftover tasks, async generators and the default
    executor shut down after) on a worker thread in a copy of the caller's
    context, blocks until it returns, and hands back its result or exception.
    An interrupt of the cell propagates once the call has stopped, jobs on its
    default executor included (see ``_OffloadedAsyncioRun.stop``).
    Anywhere else (no running loop, or another loop, as in a nested call) it
    is the stdlib function, errors included.
    """
    try:
        running = asyncio.get_running_loop()
    except RuntimeError:
        running = None
    if running is None or running is not _STATE.loop:
        return _STDLIB_ASYNCIO_RUN(main, **kwargs)
    call = _OffloadedAsyncioRun(main, kwargs)
    worker = threading.Thread(
        target=call.run,
        args=(contextvars.copy_context(),),
        name="omp-asyncio-run",
        daemon=True,
    )
    try:
        # Guarded too: an interrupt can land while start() waits for the new
        # thread, which may already be running the call.
        worker.start()
        while not call.done.wait(_ASYNCIO_RUN_POLL_SECONDS):
            pass
    except BaseException:
        call.stop()
        raise
    if call.error is not None:
        raise call.error
    return call.result


asyncio.run = _asyncio_run


# ---------------------------------------------------------------------------
# Signal handling
# ---------------------------------------------------------------------------


def _install_idle_sigint() -> None:
    try:
        signal.signal(signal.SIGINT, signal.SIG_IGN)
    except (OSError, ValueError):
        # Some platforms (Windows in non-console mode) reject this; fine.
        pass


def _exec_sigint_handler(signum: int, frame: Any) -> None:
    """Raise into the sync cell the host named (on Windows, the running cell);
    cancel named cells parked on an ``await`` instead, since raising in the idle
    event loop would unwind it and end the kernel."""
    loop = _STATE.loop
    if loop is None:
        raise KeyboardInterrupt
    current = asyncio.current_task(loop)
    running = (
        next((rid for rid, task in _STATE.executing_tasks.items() if task is current), None)
        if current is not None
        else None
    )
    if running is not None and (not _STATE.targeted_interrupts or running in _STATE.interrupt_ids):
        _STATE.interrupt_ids.discard(running)
        raise KeyboardInterrupt
    _cancel_parked_cells()


def _cancel_parked_cells() -> None:
    for rid, task in list(_STATE.executing_tasks.items()):
        if task is None:
            continue
        if _STATE.targeted_interrupts and rid not in _STATE.interrupt_ids:
            continue
        _STATE.interrupt_ids.discard(rid)
        _STATE.interrupted_tasks.add(task)
        task.cancel()


def _request_interrupt(loop: asyncio.AbstractEventLoop, rid: str) -> None:
    """Interrupt cell ``rid`` from the stdin reader thread. The signal reaches it
    in sync code; the queued cancel reaches it if a sibling's sync code holds
    the main thread; a pending interrupt is held until the named cell registers.
    Each interrupt is delivered once."""
    if rid not in _STATE.executing_tasks:
        return
    _STATE.interrupt_ids.add(rid)
    if rid not in _STATE.executing_tasks:
        _STATE.interrupt_ids.discard(rid)
        return
    task = _STATE.executing_tasks.get(rid)
    if task is None:
        return
    loop.call_soon_threadsafe(_cancel_parked_cells)
    signal.pthread_kill(threading.main_thread().ident, signal.SIGINT)


def _install_exec_sigint() -> None:
    try:
        signal.signal(signal.SIGINT, _exec_sigint_handler)
    except (OSError, ValueError):
        pass


def _begin_exec_sigint() -> None:
    _STATE.active_executions += 1
    _install_exec_sigint()


def _end_exec_sigint() -> None:
    if _STATE.active_executions > 0:
        _STATE.active_executions -= 1
    if _STATE.active_executions == 0:
        _install_idle_sigint()


_INTERRUPT_EVENT_ENV = "PI_PYTHON_INTERRUPT_EVENT"
_SYNCHRONIZE = 0x00100000
_INFINITE = 0xFFFFFFFF
_WAIT_OBJECT_0 = 0


def _interrupt_running_cell() -> None:
    """Deliver SIGINT to the main thread as a console Ctrl+C would.

    Between cells SIGINT is ignored; the handler check also keeps a stale
    interrupt from reaching the default handler, which ends the process.
    """
    if _STATE.active_executions > 0 and signal.getsignal(signal.SIGINT) is _exec_sigint_handler:
        signal.raise_signal(signal.SIGINT)


def _start_windows_interrupt_watcher() -> None:
    """Interrupt the running cell each time the host sets its named event.

    The host cannot signal the runner on Windows: Bun's ``kill("SIGINT")``
    there terminates the process, and the control channel is not read while a
    cell runs (see ``_serve_windows``). ``raise_signal`` runs Python's C
    handler, which wakes ``time.sleep`` and the event loop like Ctrl+C.
    """
    name = os.environ.pop(_INTERRUPT_EVENT_ENV, None)
    if os.name != "nt" or not name:
        return
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenEventW.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR)
    kernel32.OpenEventW.restype = wintypes.HANDLE
    kernel32.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    handle = kernel32.OpenEventW(_SYNCHRONIZE, False, name)
    if not handle:
        sys.__stderr__.write(f"omp: cannot open interrupt event {name}: WinError {ctypes.get_last_error()}\n")
        return

    def watch() -> None:
        while kernel32.WaitForSingleObject(handle, _INFINITE) == _WAIT_OBJECT_0:
            _interrupt_running_cell()

    threading.Thread(target=watch, name="omp-interrupt-watcher", daemon=True).start()


_MANAGED_ENV_KEYS = (
    "PI_SESSION_FILE",
    "PI_ARTIFACTS_DIR",
    "PI_TOOL_BRIDGE_URL",
    "PI_TOOL_BRIDGE_TOKEN",
    "PI_TOOL_BRIDGE_SESSION",
    "PI_EVAL_LOCAL_ROOTS",
    "PI_TOUCH_SOCK",
    "PI_TOUCH_ID",
    "PI_TOUCH_SYNC",
)


def _apply_request_runtime(req: dict, rid: str) -> None:
    cwd = req.get("cwd")
    if isinstance(cwd, str) and cwd:
        try:
            os.chdir(cwd)
        except OSError as exc:
            # The session cwd was moved or removed (e.g. a deleted worktree): keep running
            # in the last valid directory instead of failing every cell.
            try:
                fallback = os.getcwd()
            except OSError:
                # The process cwd is gone too (usually the same deleted directory).
                fallback = os.path.expanduser("~")
                os.chdir(fallback)
            _emit(
                {
                    "type": "stderr",
                    "id": rid,
                    "data": f"Warning: session cwd {cwd} is unavailable ({exc.strerror or exc}); this cell runs in {fallback}\n",
                }
            )
            cwd = None
    if isinstance(cwd, str) and cwd:
        try:
            sys.path.remove(cwd)
        except ValueError:
            pass
        sys.path.insert(0, cwd)

    env = req.get("env")
    if isinstance(env, dict):
        for key in _MANAGED_ENV_KEYS:
            value = env.get(key)
            if isinstance(value, str):
                os.environ[key] = value
            elif value is None:
                os.environ.pop(key, None)


def _start_parent_watchdog() -> None:
    """Self-terminate when the host process dies.

    The main loop only exits when stdin EOFs, which only happens once user
    code finishes and the next ``readline`` call returns. If the host gets
    SIGKILL mid-execution (or any way that skips graceful shutdown) the
    runner would otherwise outlive its parent and keep holding kernel
    state. Poll ``os.getppid()`` instead and ``os._exit`` the moment we get
    reparented \u2014 covers POSIX hosts. Windows has no reliable ppid
    equivalent; there we still bail out on the next stdin read.

    Cells run in this process and may monkeypatch shared modules, so the loop
    waits on a private ``threading.Event`` and binds ``os.getppid`` and
    ``os._exit`` once: a patched ``time.sleep`` (e.g. a no-op) would otherwise
    turn the poll into a busy loop pinning a core.
    """
    if os.name != "posix":
        return
    getppid = os.getppid
    exit_now = os._exit
    original_ppid = getppid()
    if original_ppid <= 1:
        return
    stop = threading.Event()  # never set; only a timer the user's cells cannot reach

    def watch() -> None:
        while not stop.wait(10):
            try:
                if getppid() != original_ppid:
                    exit_now(0)
            except Exception:
                return

    thread = threading.Thread(target=watch, name="omp-parent-watchdog", daemon=True)
    thread.start()


# ---------------------------------------------------------------------------
# Request dispatch
# ---------------------------------------------------------------------------


_TOOL_LOOP: asyncio.AbstractEventLoop | None = None
_TOOL_LOOP_LOCK = threading.Lock()


def _tool_loop() -> asyncio.AbstractEventLoop:
    """The event loop every async kernel-defined tool runs on, started on first use.

    Concurrent calls share kernel-global asyncio primitives (a cell's
    ``asyncio.Lock()`` serializing a tool across subagents, say), so they must
    share one loop: with a private loop per call, a release from another
    call's thread never wakes the waiter's selector and the waiting call hangs
    forever. It is not the cell loop, which a cell blocked in ``wait()`` on
    this tool's caller would deadlock.
    """
    global _TOOL_LOOP
    with _TOOL_LOOP_LOCK:
        if _TOOL_LOOP is None:
            loop = asyncio.new_event_loop()
            threading.Thread(target=loop.run_forever, name="omp-tool-loop", daemon=True).start()
            _TOOL_LOOP = loop
        return _TOOL_LOOP


async def _await_tool_result(awaitable: Any) -> Any:
    return await awaitable


# In-flight tool requests by id: ``None`` until an async call is on the tool
# loop, then its future. A cancel drops the entry, so a call that has not
# reached the loop yet sees itself cancelled when it gets there.
_TOOL_CALLS: dict[str, Any] = {}
_TOOL_CALLS_LOCK = threading.Lock()


def _start_tool_request(req: dict) -> None:
    """Register a tool request, then serve it on its own thread.

    Registration happens on the reader thread, before any later
    ``tool_cancel`` line for the same id is read.
    """
    rid = str(req.get("id"))
    with _TOOL_CALLS_LOCK:
        _TOOL_CALLS[rid] = None
    threading.Thread(
        target=_handle_tool_request,
        args=(req,),
        name=f"omp-tool-{rid}",
        daemon=True,
    ).start()


def _cancel_tool_request(rid: str) -> None:
    """Cancel an async tool call whose caller gave up; a finished or sync call is left alone."""
    with _TOOL_CALLS_LOCK:
        future = _TOOL_CALLS.pop(rid, None)
    if future is not None:
        future.cancel()


def _run_async_tool(rid: str, awaitable: Any) -> Any:
    """Await ``awaitable`` on the shared tool loop, honouring a cancel of request ``rid``."""
    with _TOOL_CALLS_LOCK:
        if rid not in _TOOL_CALLS:
            if inspect.iscoroutine(awaitable):
                awaitable.close()
            raise asyncio.CancelledError()
        future = asyncio.run_coroutine_threadsafe(_await_tool_result(awaitable), _tool_loop())
        _TOOL_CALLS[rid] = future
    return future.result()


def _jsonable(value: Any) -> Any:
    """Convert a tool result into a JSON-safe value without failing the request."""
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, dict):
        return {str(key): _jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [_jsonable(item) for item in value]
    return repr(value)


def _handle_tool_request(req: dict) -> None:
    """Describe or invoke a kernel-defined tool on a dedicated runner thread."""
    rid = str(req.get("id"))
    token = _CURRENT_RID.set(rid)
    status = "ok"
    _emit({"type": "started", "id": rid})
    try:
        tools = _STATE.user_ns.get("__omp_tools__") or {}
        op = req.get("op")
        if op == "describe":
            requested = req.get("names") or list(tools)
            envelope = {
                "ok": True,
                "tools": [tools[name].describe() for name in requested if name in tools],
                "missing": [name for name in requested if name not in tools],
            }
        elif op == "call":
            name = str(req.get("name") or "")
            spec = tools.get(name)
            if spec is None:
                raise KeyError(f"tool {name!r} is not defined")
            result = spec.fn(**(req.get("args") or {}))
            if inspect.isawaitable(result):
                result = _run_async_tool(rid, result)
            envelope = {"ok": True, "value": _jsonable(result)}
        else:
            raise ValueError(f"unknown tool operation {op!r}")
        _emit({"type": "reply", "id": rid, "value": _json_safe(envelope)})
    except BaseException as exc:  # noqa: BLE001 - protocol errors must settle the request
        status = "error"
        _emit_error(rid, exc)
    finally:
        with _TOOL_CALLS_LOCK:
            _TOOL_CALLS.pop(rid, None)
        _flush_stream_proxies(rid)
        _emit(
            {
                "type": "done",
                "id": rid,
                "status": status,
                "executionCount": _STATE.execution_count,
                "cancelled": False,
            }
        )
        _CURRENT_RID.reset(token)


# ---------------------------------------------------------------------------
# Memory requests
# ---------------------------------------------------------------------------

_LRU_CACHE_WRAPPER = type(functools.lru_cache(maxsize=None)(lambda: None))


@functools.cache
def _footprint_reader() -> Callable[[], int] | None:
    """Reader of the bytes this process holds in RAM, compressed or swapped out; ``None`` off macOS, Linux and Windows.

    macOS: ``phys_footprint`` (Activity Monitor's Memory column). Linux: resident plus swapped.
    Windows: private bytes.
    """
    if sys.platform.startswith("linux"):

        def read_linux() -> int:
            total = 0
            with open("/proc/self/status", encoding="ascii") as status:
                for line in status:
                    key, _, value = line.partition(":")
                    if key in ("VmRSS", "VmSwap"):
                        total += int(value.split()[0]) * 1024
            return total

        return read_linux

    import ctypes

    if sys.platform == "darwin":

        class RusageInfoV0(ctypes.Structure):
            _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [
                (name, ctypes.c_uint64)
                for name in (
                    "user_time",
                    "system_time",
                    "pkg_idle_wkups",
                    "interrupt_wkups",
                    "pageins",
                    "wired_size",
                    "resident_size",
                    "phys_footprint",
                    "proc_start_abstime",
                    "proc_exit_abstime",
                )
            ]

        proc_pid_rusage = ctypes.CDLL(None).proc_pid_rusage
        proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
        proc_pid_rusage.restype = ctypes.c_int

        def read_darwin() -> int:
            info = RusageInfoV0()
            if proc_pid_rusage(os.getpid(), 0, ctypes.byref(info)) != 0:
                raise OSError("proc_pid_rusage failed")
            return int(info.phys_footprint)

        return read_darwin

    if os.name == "nt":
        from ctypes import wintypes

        class ProcessMemoryCountersEx(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD)] + [
                (name, ctypes.c_size_t)
                for name in (
                    "PeakWorkingSetSize",
                    "WorkingSetSize",
                    "QuotaPeakPagedPoolUsage",
                    "QuotaPagedPoolUsage",
                    "QuotaPeakNonPagedPoolUsage",
                    "QuotaNonPagedPoolUsage",
                    "PagefileUsage",
                    "PeakPagefileUsage",
                    "PrivateUsage",
                )
            ]

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        get_info = kernel32.K32GetProcessMemoryInfo
        get_info.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessMemoryCountersEx), wintypes.DWORD]
        get_info.restype = wintypes.BOOL

        def read_windows() -> int:
            counters = ProcessMemoryCountersEx()
            counters.cb = ctypes.sizeof(counters)
            if not get_info(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
                raise ctypes.WinError(ctypes.get_last_error())
            return int(counters.PrivateUsage)

        return read_windows

    return None


def _memory_footprint() -> int | None:
    """Bytes this process holds (see ``_footprint_reader``), or ``None`` when the platform does not say."""
    try:
        reader = _footprint_reader()
        return reader() if reader else None
    except (OSError, ValueError, AttributeError):
        return None


def _cell_caches() -> list[Any]:
    """``functools.lru_cache``/``cache`` wrappers of functions defined in cells: globals and methods of cell classes."""
    found: dict[int, Any] = {}

    def visit(value: Any) -> None:
        if isinstance(value, (staticmethod, classmethod)):
            value = value.__func__
        if (
            isinstance(value, _LRU_CACHE_WRAPPER)
            and getattr(getattr(value, "__wrapped__", None), "__globals__", None) is _STATE.user_ns
        ):
            found[id(value)] = value

    for value in list(_STATE.user_ns.values()):
        visit(value)
        if isinstance(value, type) and value.__module__ == "__main__":
            for member in list(vars(value).values()):
                visit(member)
    return list(found.values())


def _trim_heap() -> None:
    """Return the pages glibc keeps after frees to the OS; other allocators offer no such call."""
    if not sys.platform.startswith("linux"):
        return
    try:
        import ctypes

        ctypes.CDLL(None).malloc_trim(0)
    except (OSError, AttributeError):
        pass  # not glibc (musl has no malloc_trim)


def _release_memory() -> int:
    """Clear the caches of cell-defined functions, collect garbage and trim the heap; returns how many caches held entries."""
    cleared = 0
    for cache in _cell_caches():
        if cache.cache_info().currsize:
            cache.cache_clear()
            cleared += 1
    gc.collect()
    _trim_heap()
    return cleared


def _start_memory_request(req: dict) -> None:
    """Serve a memory request on its own thread, so a release never blocks the control channel."""
    threading.Thread(
        target=_handle_memory_request,
        args=(req,),
        name=f"omp-memory-{req.get('id')}",
        daemon=True,
    ).start()


def _handle_memory_request(req: dict) -> None:
    """Reply with the footprint; above ``releaseAbove`` with no cell or tool call in flight, release memory first."""
    rid = str(req.get("id"))
    status = "ok"
    _emit({"type": "started", "id": rid})
    try:
        footprint = _memory_footprint()
        reply: dict[str, Any] = {"footprint": footprint}
        threshold = req.get("releaseAbove")
        if (
            footprint is not None
            and isinstance(threshold, int)
            and footprint > threshold
            and not _STATE.executing_tasks
            and not _TOOL_CALLS
        ):
            reply["released"] = {"caches": _release_memory(), "footprint": _memory_footprint()}
        _emit({"type": "reply", "id": rid, "value": reply})
    except BaseException as exc:  # noqa: BLE001 - protocol errors must settle the request
        status = "error"
        _emit_error(rid, exc)
    finally:
        _emit(
            {
                "type": "done",
                "id": rid,
                "status": status,
                "executionCount": _STATE.execution_count,
                "cancelled": False,
            }
        )


async def _handle_request_async(req: dict) -> None:
    rid = str(req.get("id"))
    token = _CURRENT_RID.set(rid)
    displayed_matplotlib_token = _CURRENT_DISPLAYED_MATPLOTLIB_FIGURE_IDS.set(set())
    view_sites_token = _CURRENT_VIEW_SITES.set({})
    echo_skips_token = _CURRENT_ECHO_SKIPS.set([])
    _STATE.capture_rid = rid
    _STATE.user_ns["__omp_run_id__"] = rid
    _STATE.cancel_requested = False
    _STATE.execution_count += 1
    execution_count = _STATE.execution_count
    _emit({"type": "started", "id": rid})

    status: str = "ok"
    cancelled = False

    try:
        try:
            _apply_request_runtime(req, rid)
            source = req.get("code", "")
            requested_filename = req.get("filename")
            filename = (
                requested_filename
                if isinstance(requested_filename, str) and requested_filename
                else f"<cell-{execution_count}>"
            )
            transformed = transform_cell(source)
        except SyntaxError as exc:
            _emit_error(rid, exc, source_filename=filename)
            _emit(
                {
                    "type": "done",
                    "id": rid,
                    "status": "error",
                    "executionCount": execution_count,
                    "cancelled": False,
                }
            )
            return
        except BaseException as exc:  # noqa: BLE001 - runtime setup errors must settle the request
            _emit_error(rid, exc)
            _emit(
                {
                    "type": "done",
                    "id": rid,
                    "status": "error",
                    "executionCount": execution_count,
                    "cancelled": False,
                }
            )
            return

        _begin_exec_sigint()
        task = asyncio.current_task()
        _STATE.executing_tasks[rid] = task
        try:
            if rid in _STATE.interrupt_ids:
                _STATE.interrupt_ids.discard(rid)
                raise KeyboardInterrupt
            await _exec_source_async(
                transformed,
                _STATE.user_ns,
                filename=filename,
                linecache_source=source,
            )
        except KeyboardInterrupt:
            cancelled = True
            status = "error"
            _emit_error(rid, KeyboardInterrupt("Execution interrupted"))
        except asyncio.CancelledError as exc:
            status = "error"
            cancelled = task in _STATE.interrupted_tasks
            _emit_error(rid, KeyboardInterrupt("Execution interrupted") if cancelled else exc)
        except SystemExit as exc:
            status = "error"
            _emit_error(rid, exc)
        except BaseException as exc:  # noqa: BLE001 - we want to surface every user error
            status = "error"
            _emit_error(rid, exc, source_filename=filename)
        finally:
            _STATE.executing_tasks.pop(rid, None)
            _STATE.interrupt_ids.discard(rid)
            if task in _STATE.interrupted_tasks:
                _STATE.interrupted_tasks.discard(task)
                # On Windows cells run on the long-lived serve task; clear the
                # cancel requests it absorbed (Python 3.11+).
                uncancel = getattr(task, "uncancel", None)
                if uncancel is not None:
                    while uncancel():
                        pass
            _end_exec_sigint()
            try:
                _flush_matplotlib_figures()
            except Exception:
                pass

        _flush_stream_proxies(rid)
        _emit(
            {
                "type": "done",
                "id": rid,
                "status": status,
                "executionCount": execution_count,
                "cancelled": cancelled,
            }
        )
    finally:
        _STATE.executing_tasks.pop(rid, None)
        _STATE.interrupt_ids.discard(rid)
        if _STATE.capture_rid == rid:
            _STATE.capture_rid = None
        _flush_stream_proxies(rid)
        _CURRENT_RID.reset(token)
        _CURRENT_DISPLAYED_MATPLOTLIB_FIGURE_IDS.reset(displayed_matplotlib_token)
        _CURRENT_VIEW_SITES.reset(view_sites_token)
        _CURRENT_ECHO_SKIPS.reset(echo_skips_token)


def _emit_error(rid: str, exc: BaseException, source_filename: str | None = None) -> None:
    if isinstance(exc, SyntaxError) and source_filename is not None and exc.filename == source_filename:
        # Syntax error in the executed source itself: every stack frame is
        # runner machinery, so emit only the caret display, like a REPL.
        tb_lines = traceback.format_exception_only(type(exc), exc)
    else:
        # Magics execute between the cell and loaded script. Omit runner
        # frames throughout that chain, not just before the first user frame.
        # Internal-only failures retain their full traceback for diagnosis.
        formatted = traceback.TracebackException.from_exception(exc)
        user_frames = [frame for frame in formatted.stack if frame.filename != __file__]
        if user_frames:
            formatted.stack = traceback.StackSummary.from_list(user_frames)
        tb_lines = list(formatted.format())
    if isinstance(exc, ModuleNotFoundError) and exc.name:
        tb_lines.append(
            f"Install the distribution that provides module {exc.name!r} with "
            "`%pip install <distribution-name>` in eval. "
            "Distribution names can differ from import names."
        )
    _emit(
        {
            "type": "error",
            "id": rid,
            "ename": type(exc).__name__,
            "evalue": str(exc),
            "traceback": [line.rstrip("\n") for line in tb_lines],
        }
    )


# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------


def _parse_request(line: str) -> dict | None:
    """Parse one NDJSON control line, or ``None`` when it should be skipped.

    Emits a ``ProtocolError`` frame for malformed JSON so the host sees the
    same diagnostic the reader has always produced.
    """
    try:
        return json.loads(line)
    except json.JSONDecodeError as exc:
        _emit(
            {
                "type": "error",
                "id": "",
                "ename": "ProtocolError",
                "evalue": f"Invalid JSON request: {exc}",
                "traceback": [],
            }
        )
        return None


def _read_stdin(loop: asyncio.AbstractEventLoop, queue: asyncio.Queue, stdin) -> None:
    """Feed control-channel requests to the event loop from a reader thread.

    POSIX only -- see ``_serve_windows`` for why Windows cannot run a
    perpetually blocked stdin reader.
    """
    for raw_line in stdin:
        line = raw_line.strip()
        if not line:
            continue
        req = _parse_request(line)
        if req is None:
            continue
        if req.get("type") == "tool":
            _start_tool_request(req)
            continue
        if req.get("type") == "tool_cancel":
            _cancel_tool_request(str(req.get("id")))
            continue
        if req.get("type") == "memory":
            _start_memory_request(req)
            continue
        if req.get("type") == "interrupt":
            _request_interrupt(loop, str(req.get("id")))
            continue
        if req.get("type") != "exit":
            _STATE.executing_tasks[str(req.get("id"))] = None
        loop.call_soon_threadsafe(queue.put_nowait, req)
    loop.call_soon_threadsafe(queue.put_nowait, {"type": "exit"})


async def _serve_posix(loop: asyncio.AbstractEventLoop, stdin) -> None:
    """Dispatch requests concurrently, one asyncio task per request.

    A background thread reads stdin and enqueues requests so a cell parked on
    a top-level ``await`` (an ``await agent(...)`` bridge call, say) does not
    block sibling requests: auto-backgrounded cells, user Python shortcuts, and
    kernel-defined tool calls from subagents can all be in flight on one kernel
    at once. The reader thread stays blocked in a
    control-channel read for its whole life, which is safe on POSIX but wedges
    native-extension imports on Windows (see ``_serve_windows``).
    """
    queue: asyncio.Queue = asyncio.Queue()
    _STATE.targeted_interrupts = True
    reader = threading.Thread(
        target=_read_stdin,
        args=(loop, queue, stdin),
        name="omp-stdin-reader",
        daemon=True,
    )
    reader.start()

    tasks: set[asyncio.Task] = set()

    def _task_done(task: asyncio.Task) -> None:
        tasks.discard(task)
        try:
            exc = task.exception()
        except asyncio.CancelledError:
            return
        if exc is not None:
            _emit_error("", exc)

    try:
        while True:
            req = await queue.get()
            if req.get("type") == "exit":
                break
            task = asyncio.create_task(_handle_request_async(req))
            tasks.add(task)
            task.add_done_callback(_task_done)
    finally:
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        _STATE.executing_tasks.clear()
        _STATE.interrupt_ids.clear()


async def _serve_windows(loop: asyncio.AbstractEventLoop, stdin) -> None:
    """Dispatch requests serially, serving tool requests between cells.

    A thread perpetually parked in a blocking control-channel read deadlocks
    native-extension imports (NumPy in particular) under a pipe-backed
    subprocess on Windows: the native DLL load and the concurrent stdin read
    wedge each other (numpy#24290, issue #7985). Reading each line via
    ``run_in_executor`` confines the stdin read to the gap *between* requests
    -- once a line arrives the reader returns, so no thread is reading stdin
    while a cell (and its imports) run. The trade-off is that requests are
    handled one at a time instead of interleaved; on Windows that is strictly
    better than the alternative, since any concurrent reader deadlocks the
    import outright.
    """
    while True:
        raw_line = await loop.run_in_executor(None, stdin.readline)
        if not raw_line:
            break  # EOF: the host closed the control channel.
        line = raw_line.strip()
        if not line:
            continue
        req = _parse_request(line)
        if req is None:
            continue
        if req.get("type") == "exit":
            break
        if req.get("type") == "tool":
            _start_tool_request(req)
            continue
        if req.get("type") == "tool_cancel":
            _cancel_tool_request(str(req.get("id")))
            continue
        if req.get("type") == "memory":
            _start_memory_request(req)
            continue
        if req.get("type") == "interrupt":
            continue  # read only between cells, after the cell it named settled
        try:
            await _handle_request_async(req)
        except asyncio.CancelledError:
            raise  # task cancellation must propagate; never swallow it and spin
        except BaseException as exc:  # noqa: BLE001 - one bad request must not wedge the loop
            _emit_error(str(req.get("id", "")), exc)


async def _main_async() -> None:
    sys.stdout = _StreamProxy("stdout")
    sys.stderr = _StreamProxy("stderr")
    _install_idle_sigint()
    _start_parent_watchdog()
    _start_capture_drain()
    _start_windows_interrupt_watcher()

    stdin = _CONTROL_IN
    if stdin is None:
        return

    loop = asyncio.get_running_loop()
    _STATE.loop = loop

    if os.name == "nt":
        await _serve_windows(loop, stdin)
    else:
        await _serve_posix(loop, stdin)


def main() -> None:
    asyncio.run(_main_async())


if __name__ == "__main__":
    main()
