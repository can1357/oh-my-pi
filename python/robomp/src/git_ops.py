"""Low-level git primitives with ephemeral PAT injection.

The PAT is supplied through `git --config-env=http.<url>.extraHeader=ENVVAR`
when a verified HTTPS remote is known, or the legacy global `http.extraHeader`
path for older direct callers. Git expands the env var inside the spawned
process; the secret never appears in argv visible to other UIDs via
`/proc/<pid>/cmdline`.

Used by:
- `robomp.sandbox.LocalGitTransport` for in-process git operations when no
  proxy is configured.
- `robomp.proxy.server` for proxied operations on the gh-proxy side.
"""

from __future__ import annotations

import base64
import errno
import logging
import os
import platform
import re
import stat
import subprocess
from collections.abc import Callable, Mapping
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from robomp.safe_fs import (
    Registration,
    RegistrationDropError,
    delete_registration,
    drop_worktree_registration,
    find_git_dir,
    open_dir_without_links,
    real_path,
    registered_worktrees,
)

log = logging.getLogger(__name__)

# Per-call env var name. `git --config-env` reads the header value from this
# env entry inside the spawned process — never persisted into `.git/config`.
AUTH_ENV_VAR = "ROBOMP_GIT_HTTP_AUTH"
_TOKEN_ALLOWED_PROTOCOLS = "https"
_TOKEN_SAFE_CONFIG = [
    "protocol.allow=never",
    "protocol.https.allow=always",
    "protocol.http.allow=never",
    "protocol.git.allow=never",
    "protocol.ssh.allow=never",
    "protocol.file.allow=never",
    "protocol.ext.allow=never",
    "credential.helper=",
    "core.askPass=",
    "core.hooksPath=/dev/null",
    "http.proxy=",
    "http.sslVerify=true",
    "http.extraHeader=",
]
_GIT_SUBPROCESS_SCRUBBED_ENV_KEYS = (
    AUTH_ENV_VAR,
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "GITHUB_WEBHOOK_SECRET",
    "ROBOMP_REPLAY_TOKEN",
    "ROBOMP_GH_PROXY_HMAC_KEY",
)


def _git_subprocess_env() -> dict[str, str]:
    env = dict(os.environ)
    for key in _GIT_SUBPROCESS_SCRUBBED_ENV_KEYS:
        env.pop(key, None)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_ASKPASS"] = ""
    env["SSH_ASKPASS"] = ""
    return env


# git matches `http.<url>.*` / `credential.<url>.*` against the FULL request
# URL, and the longest path-prefix wins — so a base-only override loses to an
# agent-planted repo-local key like `http.<url>/info/refs.proxy=http://evil`,
# which would route the token-bearing fetch through an attacker proxy and read
# the injected Authorization header. Override every git smart-HTTP request path
# the fetch/push can actually hit. The set is exhaustive: a repo-local key
# longer than the real request path can't match it, and `GIT_CONFIG_SYSTEM`/
# `GLOBAL` are already nulled, so repo-local `.git/config` is the only competing
# source. We blank `proxy` and force `sslVerify=true` — no proxy plus verified
# TLS leaves no interception point, so the PAT can't be captured — and blank
# `credential.helper` (a forced 401 would otherwise run a repo-configured
# `!cmd` helper with the PAT still in the environment). We deliberately do NOT
# touch `sslCAInfo`/`sslCAPath`: blanking them makes libcurl fail with "error
# setting certificate verify locations" before any TLS, breaking every real
# github fetch; and with the proxy neutralized an attacker-set CA only yields a
# self-inflicted fetch failure, never interception. `extraHeader` is blanked
# only at the base — the real header is injected right after via `--config-env`,
# and a path-scoped blank would strip it (auth failure).
_GIT_SMART_HTTP_PATHS = ("", "/info", "/info/refs", "/git-upload-pack", "/git-receive-pack")


def _token_url_safe_config(auth_url: str | None) -> list[str]:
    if auth_url is None:
        return []
    items: list[str] = []
    for suffix in _GIT_SMART_HTTP_PATHS:
        scoped = f"{auth_url}{suffix}"
        items += [
            f"http.{scoped}.proxy=",
            f"http.{scoped}.sslVerify=true",
            f"credential.{scoped}.helper=",
        ]
    items.append(f"http.{auth_url}.extraHeader=")
    return items


def _http_extra_header_key(auth_url: str | None) -> str:
    if auth_url is None:
        return "http.extraHeader"
    return f"http.{auth_url}.extraHeader"


_CRED_URL = re.compile(r"(https?://)([^:/@\s]+):([^@/\s]+)@")
_BAD_OBJECT_REF_RE = re.compile(
    r"(?:fatal: bad object (?P<bad>refs/[^\s]+)|error: (?P<invalid>refs/[^\s]+) does not point to a valid object!)"
)
# A linked worktree's `HEAD` detached at a missing object, which git names `worktrees/<id>/HEAD`.
_BAD_WORKTREE_HEAD_RE = re.compile(
    r"(?:fatal: bad object worktrees/(?P<bad>[^/\s]+)/HEAD\b"
    r"|error: worktrees/(?P<invalid>[^/\s]+)/HEAD does not point to a valid object!)"
)
_FETCH_PRUNE_REPAIR_ATTEMPTS = 8

_SHARED_OMP_GID = 2000
_AGENT_HOME = Path("/srv/agent-home")


def _slot_permissions_active(slot_uid: int | None) -> bool:
    return slot_uid is not None and platform.system() == "Linux" and os.geteuid() == 0


def _slot_subprocess_kwargs(slot_uid: int | None) -> dict[str, Any]:
    if not _slot_permissions_active(slot_uid):
        return {}
    assert slot_uid is not None
    return {"user": slot_uid, "group": slot_uid, "extra_groups": [_SHARED_OMP_GID], "umask": 0o002}


def _append_safe_directory(env: dict[str, str], repo_dir: Path) -> None:
    count = int(env.get("GIT_CONFIG_COUNT", "0"))
    env[f"GIT_CONFIG_KEY_{count}"] = "safe.directory"
    env[f"GIT_CONFIG_VALUE_{count}"] = str(repo_dir)
    env["GIT_CONFIG_COUNT"] = str(count + 1)


def _local_remote_safe_directory(remote_url: str, *, cwd: Path) -> Path | None:
    """Return a local filesystem remote path that git may need whitelisted."""
    raw = remote_url.strip()
    if not raw:
        return None
    if raw.startswith("file://"):
        parsed = urlparse(raw)
        if parsed.netloc not in ("", "localhost"):
            return None
        return Path(parsed.path)
    if "://" in raw or re.match(r"^[^/\\s]+:", raw):
        return None
    path = Path(raw)
    return path if path.is_absolute() else (cwd / path).resolve()


def redact_credentials(text: str | None) -> str:
    """Strip `user:password@` from any embedded URL in `text`."""
    if not text:
        return text or ""
    return _CRED_URL.sub(r"\1***@", text)


def _redacted_cmd(cmd: list[str]) -> list[str]:
    return [redact_credentials(part) for part in cmd]


class GitCommandError(RuntimeError):
    """Wraps a failed git subprocess with credentials redacted from argv and stderr."""

    def __init__(self, cmd: list[str], returncode: int, stdout: str, stderr: str) -> None:
        self.returncode = returncode
        self.stdout = redact_credentials(stdout)
        self.stderr = redact_credentials(stderr)
        self.cmd = _redacted_cmd(cmd)
        msg = self.stderr.strip() or self.stdout.strip() or f"exit {returncode}"
        super().__init__(f"git {' '.join(self.cmd[1:])} failed: {msg}")


def _basic_auth_header(token: str) -> str:
    """Build the `Authorization: Basic …` header value for a PAT.

    GitHub accepts `x-access-token:<PAT>` over HTTPS Basic auth; that form
    works for fine-grained tokens, classic PATs, and GitHub App installation
    tokens alike.
    """
    raw = f"x-access-token:{token}".encode()
    return f"Authorization: Basic {base64.b64encode(raw).decode('ascii')}"


_DEFAULT_GIT_TIMEOUT_SECONDS = 120.0
"""Hard wall-clock cap on any one `git` invocation. Overridable per-call.

A hung child (auth prompt, network stall, server-side packfile generation
that never finishes) MUST NOT pin the calling thread forever — especially
when the gh-proxy invokes `_run_git` from an executor and bounds its OWN
wait via `asyncio.wait_for`. The asyncio bound returns control to the
event loop, but only this `timeout=` + kill below frees the OS process.
"""


def _run_git(
    args: list[str],
    *,
    cwd: Path | None,
    token: str | None,
    auth_url: str | None = None,
    extra_env: Mapping[str, str] | None = None,
    safe_directory: Path | None = None,
    user: int | None = None,
    group: int | None = None,
    extra_groups: list[int] | tuple[int, ...] | None = None,
    umask: int | None = None,
    timeout: float | None = None,
    input: str | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run `git <args>` with optional PAT injection via `--config-env`.

    When `auth_url` is supplied, the PAT header is scoped to that exact
    HTTPS URL (`http.<url>.extraHeader`) and git is restricted to the HTTPS
    transport. That keeps a token-bearing invocation from handing the header
    to another host, following `url.*.insteadOf` to `ext::`/ssh/file helpers,
    or running workspace hooks with the token in the environment.

    A returncode of 0 returns the populated `CompletedProcess`. Non-zero exit
    returns the same shape; callers either `_check` it or inspect manually
    (e.g. when probing for ref existence). Stdout/stderr are always
    credential-redacted before being returned.
    """
    env = _git_subprocess_env()
    if user is not None and _AGENT_HOME.is_dir():
        env["HOME"] = str(_AGENT_HOME)
    if extra_env:
        env.update(extra_env)
    if safe_directory is not None:
        _append_safe_directory(env, safe_directory)

    cmd: list[str] = ["git", "-c", "protocol.ext.allow=never"]
    if token:
        env[AUTH_ENV_VAR] = _basic_auth_header(token)
        if auth_url is not None:
            env["GIT_ALLOW_PROTOCOL"] = _TOKEN_ALLOWED_PROTOCOLS
            env["GIT_CONFIG_NOSYSTEM"] = "1"
            env["GIT_CONFIG_SYSTEM"] = os.devnull
            env["GIT_CONFIG_GLOBAL"] = os.devnull
            for item in [*_TOKEN_SAFE_CONFIG, *_token_url_safe_config(auth_url)]:
                cmd.extend(["-c", item])
        cmd.extend(["--config-env", f"{_http_extra_header_key(auth_url)}={AUTH_ENV_VAR}"])
    cmd.extend(args)
    log.debug("git", extra={"cmd": _redacted_cmd(cmd), "cwd": str(cwd) if cwd else None})
    effective_timeout = _DEFAULT_GIT_TIMEOUT_SECONDS if timeout is None else timeout
    subprocess_kwargs: dict[str, Any] = {}
    if user is not None:
        subprocess_kwargs["user"] = user
    if group is not None:
        subprocess_kwargs["group"] = group
    if extra_groups is not None:
        subprocess_kwargs["extra_groups"] = extra_groups
    if umask is not None:
        subprocess_kwargs["umask"] = umask
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(cwd) if cwd else None,
            env=env,
            check=False,
            capture_output=True,
            text=True,
            timeout=effective_timeout,
            input=input,
            **subprocess_kwargs,
        )
    except subprocess.TimeoutExpired as exc:
        # `subprocess.run` already kills the direct child when the timeout
        # fires, but we explicitly re-raise as `GitCommandError` so callers
        # don't have to special-case `TimeoutExpired` alongside the regular
        # non-zero-exit error path. 124 mirrors GNU `timeout`.
        stdout = redact_credentials(exc.stdout or "") if isinstance(exc.stdout, str) else ""
        stderr_msg = f"git timed out after {effective_timeout:.0f}s: {' '.join(_redacted_cmd(cmd))}"
        raise GitCommandError(cmd, 124, stdout, stderr_msg) from exc
    if proc.stdout:
        proc.stdout = redact_credentials(proc.stdout)
    if proc.stderr:
        proc.stderr = redact_credentials(proc.stderr)
    return proc


def _check(proc: subprocess.CompletedProcess[str], cmd: list[str]) -> subprocess.CompletedProcess[str]:
    if proc.returncode != 0:
        raise GitCommandError(cmd, proc.returncode, proc.stdout, proc.stderr)
    return proc


def _resolve_alternate_path(objects_dir: Path, raw: str) -> Path:
    path = Path(raw)
    if path.is_absolute():
        return path
    return (objects_dir / path).resolve()


def _prune_missing_alternates(repo_dir: Path) -> bool:
    """Drop object alternates that point at directories no longer mounted.

    The bot never configures alternates for pool clones. If one leaks in from
    an external git invocation and points at a temp directory, every later
    fetch emits warnings and refs whose objects lived only there become
    unreadable. Removing the dead alternate lets the repair path below delete
    those broken refs and recover the pool without recloning it.

    With slot isolation on, a slot can write `objects/`, so `objects/info` is
    opened from the resolved pool directory without following a link below
    it, and `alternates` is read, rewritten in place and deleted through that
    directory's fd. A link or a second hard link at `alternates` is left as it
    is: root would write through it into a file that can be outside the pool.
    A git directory outside the pool is left alone too.
    """
    root = Path(os.path.realpath(repo_dir))
    git_dir = find_git_dir(root)
    if git_dir is None:
        return False
    objects_dir = git_dir / "objects"
    with ExitStack() as stack:
        try:
            info = open_dir_without_links(root, objects_dir / "info")
            stack.callback(os.close, info)
            fd = os.open("alternates", os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=info)
            stack.callback(os.close, fd)
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                return False
            with open(fd, "rb", closefd=False) as alternates:
                lines = alternates.read().decode("utf-8").splitlines()
        except (OSError, ValueError):
            return False

        kept: list[str] = []
        changed = False
        for line in lines:
            raw = line.strip()
            if not raw:
                changed = True
                continue
            if _resolve_alternate_path(objects_dir, raw).is_dir():
                kept.append(line)
            else:
                changed = True

        if not changed:
            return False
        try:
            if kept:
                os.ftruncate(fd, 0)
                os.pwrite(fd, ("\n".join(kept) + "\n").encode("utf-8"), 0)
            else:
                os.unlink("alternates", dir_fd=info)
        except OSError as exc:
            log.warning("failed to prune missing git alternates", extra={"repo_dir": str(repo_dir), "error": str(exc)})
            return False
    log.warning("pruned missing git alternates", extra={"repo_dir": str(repo_dir)})
    return True


def _is_safe_ref_name(ref: str) -> bool:
    if not ref.startswith("refs/"):
        return False
    if any(ch in ref for ch in "\0\r\n\t "):
        return False
    return all(part not in ("", ".", "..") for part in ref.split("/"))


def _bad_refs_from_fetch_output(output: str) -> tuple[str, ...]:
    refs: list[str] = []
    seen: set[str] = set()
    for match in _BAD_OBJECT_REF_RE.finditer(output):
        ref = match.group("bad") or match.group("invalid") or ""
        if ref in seen or not _is_safe_ref_name(ref):
            continue
        seen.add(ref)
        refs.append(ref)
    return tuple(refs)


def _bad_worktree_heads_from_fetch_output(output: str) -> tuple[str, ...]:
    """The registration ids of the `worktrees/<id>/HEAD` the fetch reports as bad objects, each once."""
    ids: list[str] = []
    for match in _BAD_WORKTREE_HEAD_RE.finditer(output):
        entry_id = match.group("bad") or match.group("invalid") or ""
        if entry_id not in ids and entry_id not in ("", ".", ".."):
            ids.append(entry_id)
    return tuple(ids)


def _worktrees_holding_refs(repo_dir: Path, refs: tuple[str, ...]) -> dict[str, list[str]]:
    """Map each ref in ``refs`` to the linked worktrees whose ``HEAD`` is on it.

    Git checks every worktree's ``HEAD`` when it fetches: one detached at a
    missing object fails the fetch (`_worktrees_with_bad_heads`). A ``HEAD``
    on a branch whose ref is gone is unborn and is not checked, so once the
    bad ref is deleted (`_delete_ref`) the fetch recovers even while a
    registration's ``HEAD`` still names it (git 2.47.3). That registration
    still holds the branch, though: `git worktree add -b <branch>` refuses it
    ("is already used by worktree"), so the workspace on that branch cannot
    be added again until the registration is dropped.

    Each `worktrees/<id>` entry's `HEAD` is read as `registered_worktrees`
    reads it, with no listing parsed, so one oddly named entry cannot stop the
    repair; the pool's own (main) worktree is never one of them. A path is
    the worktree's resolved path.
    """
    if not refs:
        return {}
    refs_set = set(refs)
    by_ref: dict[str, list[str]] = {}
    for registration in registered_worktrees(repo_dir):
        if registration.head in refs_set:
            by_ref.setdefault(registration.head, []).append(registration.worktree)
    return by_ref


def _worktrees_with_bad_heads(repo_dir: Path, ids: tuple[str, ...]) -> dict[str, list[str]]:
    """Map each registration id in ``ids`` to the linked worktree whose `HEAD`, on no ref, the fetch reports as bad.

    Git names a linked worktree's `HEAD` `worktrees/<id>/HEAD`, and one
    detached at a missing object fails every fetch of the pool ("fatal: bad
    object worktrees/<id>/HEAD", git 2.47.3). It is on no ref, so no ref the
    repair deletes clears it: its registration must go. Each id is matched
    against the names of the entries `registered_worktrees` lists through
    directories opened without following a link, and is never used as a
    path. An entry whose `HEAD` is on a ref is left to that ref's repair. A
    path is the worktree's resolved path.
    """
    if not ids:
        return {}
    wanted = set(ids)
    by_id: dict[str, list[str]] = {}
    for registration in registered_worktrees(repo_dir):
        entry_id = os.path.basename(registration.entry)
        if entry_id in wanted and registration.head is None:
            by_id.setdefault(entry_id, []).append(registration.worktree)
    return by_id


def _drop_holding_registrations(
    repo_dir: Path, paths: list[str], name: str, holds: Callable[[Registration], bool]
) -> bool:
    """Drop the registrations of the linked worktrees at ``paths`` that ``holds`` picks; delete no checkout; True if any went.

    ``name`` is the bad object's name in the fetch's error: a ref whose
    holders are the registrations on it, or `worktrees/<id>/HEAD`, whose
    holder is that registration, detached at a missing object. Dropping a
    registration on a ref frees its branch for the next `git worktree add`
    (`_worktrees_holding_refs`); the fetch recovers once the ref is deleted.
    Dropping one detached at a missing object is what lets the fetch recover
    (`_worktrees_with_bad_heads`). No checkout is deleted: with slot
    isolation on, every slot can write every registration's `HEAD` and put
    it on a ref it planted as a bad object, or on a missing object, so a
    checkout on it can be another workspace's, uncommitted work included.
    Whatever is at a path is left as it is. Once nothing is there, every dead
    registration at or under the path goes, locked or not
    (`drop_worktree_registration`). While something is there, its holding
    registrations go, unless a registration of the path is locked: then all
    of them are kept. Git does not run: `git worktree remove` deletes the
    checkout. A registration that cannot be deleted raises
    RegistrationDropError, after the other paths are done.
    """
    registered = registered_worktrees(repo_dir)
    failed: list[str] = []
    dropped = False
    for path in dict.fromkeys(paths):
        target = real_path(path)
        entries = [registration for registration in registered if registration.worktree == target]
        holders = [registration.entry for registration in entries if holds(registration)]
        if not holders:
            log.warning(
                "left a path no linked worktree on the bad ref registers during fetch repair",
                extra={"repo_dir": str(repo_dir), "worktree": target},
            )
            continue
        present = os.path.lexists(target)
        if present and any(registration.locked for registration in entries):
            log.warning(
                "kept the locked registrations of a worktree on the bad ref during fetch repair",
                extra={"repo_dir": str(repo_dir), "worktree": target},
            )
            continue
        try:
            if present:
                for holder in holders:
                    delete_registration(repo_dir, holder)
            else:
                drop_worktree_registration(Path(target), repo_dir, under=True)
        except RegistrationDropError as exc:
            failed.append(str(exc))
            continue
        except (OSError, ValueError) as exc:
            failed.append(f"{target}: {exc}")
            continue
        dropped = True
        log.warning(
            "dropped the registration of a worktree on the bad ref during fetch repair",
            extra={"repo_dir": str(repo_dir), "worktree": target, "git_ref": name},
        )
    if failed:
        raise RegistrationDropError(f"could not drop the registrations that hold {name}: " + "; ".join(failed))
    return dropped


def _drop_holding_registrations_or_log(
    repo_dir: Path, paths: list[str], name: str, holds: Callable[[Registration], bool]
) -> bool:
    """`_drop_holding_registrations`, with a registration it cannot drop logged and left; True if any went."""
    try:
        return _drop_holding_registrations(repo_dir, paths, name, holds)
    except RegistrationDropError as exc:
        log.warning(
            "failed to drop the registration of a worktree on the bad ref during fetch repair",
            extra={"repo_dir": str(repo_dir), "git_ref": name, "error": str(exc)},
        )
        return False


def _open_dir_if_there(top: Path, path: Path) -> int | None:
    """`open_dir_without_links(top, path)`, or None when ``path``, or a directory on the way to it, is not there."""
    try:
        return open_dir_without_links(top, path)
    except (FileNotFoundError, NotADirectoryError):
        return None


def _read_packed_refs(git_fd: int) -> tuple[bytes, int] | None:
    """The bytes and mode of `packed-refs` in directory fd ``git_fd``, or None when there is none.

    It is opened without following a link and must be a regular file:
    anything else raises OSError.
    """
    try:
        fd = os.open("packed-refs", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=git_fd)
    except FileNotFoundError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "packed-refs is not a regular file")
        with open(fd, "rb", closefd=False) as packed:
            return packed.read(), stat.S_IMODE(st.st_mode)
    finally:
        os.close(fd)


def _without_packed_ref(packed: bytes, ref: str) -> bytes | None:
    """``packed`` (a `packed-refs` file) without ``ref``'s line and the `^` peeled line after it; None when ``ref`` is not in it."""
    name = os.fsencode(ref)
    kept: list[bytes] = []
    found = dropping = False
    for line in packed.splitlines(keepends=True):
        if dropping and line.startswith(b"^"):
            continue
        dropping = not line.startswith((b"#", b"^")) and line.rstrip(b"\r\n").partition(b" ")[2] == name
        if dropping:
            found = True
        else:
            kept.append(line)
    return b"".join(kept) if found else None


def _write_packed_refs(git_fd: int, data: bytes, mode: int) -> None:
    """Put ``data`` in place as `packed-refs` in directory fd ``git_fd``, with mode ``mode``, as git does under its lock.

    ``data`` goes to a new `packed-refs.new` (`O_EXCL`: anything already at
    that name, a link included, refuses the write) that is then renamed over
    `packed-refs`, so a link swapped in at `packed-refs` after it was read is
    replaced, never written through.
    """
    fd = os.open("packed-refs.new", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=git_fd)
    try:
        os.fchmod(fd, mode)
        with open(fd, "wb", closefd=False) as out:
            out.write(data)
        os.rename("packed-refs.new", "packed-refs", src_dir_fd=git_fd, dst_dir_fd=git_fd)
    except BaseException:
        try:
            os.unlink("packed-refs.new", dir_fd=git_fd)
        except FileNotFoundError:
            pass
        raise
    finally:
        os.close(fd)


def _release_packed_refs_lock(git_fd: int) -> None:
    try:
        os.unlink("packed-refs.lock", dir_fd=git_fd)
    except FileNotFoundError:
        pass


def _delete_ref(repo_dir: Path, ref: str) -> bool:
    """Delete ``ref``, then its reflog, from ``repo_dir``'s git directory without following a link below it; True if ``ref`` was there.

    With slot isolation on, a slot can write the pool's `refs`, `logs` and
    `packed-refs`, and `git update-ref -d` follows a link a slot leaves at a
    ref directory into whatever it names, another pool's branches included.
    So each step goes through a directory opened from the resolved pool
    without following a link: the ref's directory is opened,
    `packed-refs.lock` is taken (`O_EXCL`: a lock another git holds, or
    anything a slot left at that name, refuses it), `packed-refs` is read (a
    link or anything but a regular file there is refused), the packed entry
    is dropped (`_write_packed_refs`), the loose ref is unlinked (a link at
    the ref itself is unlinked, never what it names), then its reflog, and
    the lock is released last. As in git's own deletion, the lock is taken
    before anything is deleted, and the packed entry goes before the loose
    ref, so the ref never reads as an older packed value. Each refusal up to
    the packed rewrite raises OSError and leaves the ref, its packed entry
    and its reflog as they were. Once the ref is gone, a reflog behind a
    link, or one that cannot be unlinked, is left with a warning. ``ref`` is
    a name `_is_safe_ref_name` accepts.
    """
    root = Path(os.path.realpath(repo_dir))
    git_dir = find_git_dir(root)
    if git_dir is None:
        return False
    parent, name = os.path.split(ref)
    with ExitStack() as stack:
        git_fd = open_dir_without_links(root, git_dir)
        stack.callback(os.close, git_fd)
        ref_fd = _open_dir_if_there(root, git_dir / parent)
        loose = False
        if ref_fd is not None:
            stack.callback(os.close, ref_fd)
            try:
                loose = not stat.S_ISDIR(os.stat(name, dir_fd=ref_fd, follow_symlinks=False).st_mode)
            except FileNotFoundError:
                pass
        lock_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        os.close(os.open("packed-refs.lock", lock_flags, 0o600, dir_fd=git_fd))
        stack.callback(_release_packed_refs_lock, git_fd)
        packed = _read_packed_refs(git_fd)
        rewritten = None if packed is None else _without_packed_ref(packed[0], ref)
        if packed is not None and rewritten is not None:
            _write_packed_refs(git_fd, rewritten, packed[1])
        if ref_fd is not None and loose:
            os.unlink(name, dir_fd=ref_fd)
        if rewritten is None and not loose:
            return False
        try:
            log_fd = _open_dir_if_there(root, git_dir / "logs" / parent)
            if log_fd is not None:
                try:
                    os.unlink(name, dir_fd=log_fd)
                except FileNotFoundError:
                    pass
                finally:
                    os.close(log_fd)
        except (OSError, ValueError) as exc:
            log.warning(
                "left the reflog of a deleted git ref during fetch repair",
                extra={"repo_dir": str(repo_dir), "git_ref": ref, "error": str(exc)},
            )
    return True


def _delete_bad_refs(repo_dir: Path, output: str) -> bool:
    """Repair the bad objects ``output`` names; True if it changed anything.

    For each bad ref, the registrations on it are dropped, then the ref is
    deleted. A registration that cannot be dropped is logged and left, and
    its ref is still deleted (`_delete_ref`, which refuses what it cannot
    delete safely): the ref names an object that does not exist, so while it
    stays every fetch of the pool fails on it, and deleting it changes
    neither the registration nor its checkout, whose `HEAD` then names a
    branch with no commit. For each bad `worktrees/<id>/HEAD`, a `HEAD`
    detached at a missing object, that registration is dropped
    (`_worktrees_with_bad_heads`); one that cannot be dropped is logged and
    left. A failure on one does not stop the later ones.
    """
    bad_refs = _bad_refs_from_fetch_output(output)
    bad_heads = _bad_worktree_heads_from_fetch_output(output)
    if not bad_refs and not bad_heads:
        return False
    holding = _worktrees_holding_refs(repo_dir, bad_refs)
    changed = False
    for ref in bad_refs:
        worktrees = holding.get(ref) or []
        if worktrees and _drop_holding_registrations_or_log(
            repo_dir, worktrees, ref, lambda registration, ref=ref: registration.head == ref
        ):
            changed = True
        try:
            deleted = _delete_ref(repo_dir, ref)
        except (OSError, ValueError) as exc:
            log.warning(
                "failed to delete invalid git ref during fetch repair",
                extra={"repo_dir": str(repo_dir), "git_ref": ref, "error": str(exc)},
            )
            continue
        if deleted:
            changed = True
            log.warning(
                "deleted invalid git ref during fetch repair",
                extra={"repo_dir": str(repo_dir), "git_ref": ref},
            )
    detached = _worktrees_with_bad_heads(repo_dir, bad_heads)
    for entry_id in bad_heads:
        name = f"worktrees/{entry_id}/HEAD"
        worktrees = detached.get(entry_id) or []
        if not worktrees:
            log.warning(
                "found no detached registration for a bad worktree HEAD during fetch repair",
                extra={"repo_dir": str(repo_dir), "git_ref": name},
            )
            continue
        if _drop_holding_registrations_or_log(
            repo_dir,
            worktrees,
            name,
            lambda registration, entry_id=entry_id: (
                os.path.basename(registration.entry) == entry_id and registration.head is None
            ),
        ):
            changed = True
    return changed


def _repair_fetch_prune_failure(repo_dir: Path, output: str) -> bool:
    pruned_alternates = _prune_missing_alternates(repo_dir)
    deleted_refs = _delete_bad_refs(repo_dir, output)
    return pruned_alternates or deleted_refs


def _explicit_remote_env(remote_url: str | None, *, cwd: Path) -> dict[str, str] | None:
    if remote_url is None:
        return None
    local_remote = _local_remote_safe_directory(remote_url, cwd=cwd)
    if local_remote is None:
        return None
    env: dict[str, str] = {}
    _append_safe_directory(env, local_remote)
    return env


def _branch_refspec(ref: str) -> str:
    if ":" in ref or ref.startswith("refs/") and not ref.startswith("refs/heads/"):
        return ref
    branch = ref.removeprefix("refs/heads/")
    return f"+refs/heads/{branch}:refs/remotes/origin/{branch}"


# ---------- Public primitives ----------


def clone(
    target: Path,
    *,
    clone_url: str,
    default_branch: str,
    token: str | None,
    auth_url: str | None = None,
    safe_directory: Path | None = None,
) -> None:
    """Fresh `git clone --filter=blob:none` into `target`."""
    target.parent.mkdir(parents=True, exist_ok=True)
    args = [
        "clone",
        "--filter=blob:none",
        "--no-tags",
        "--branch",
        default_branch,
        clone_url,
        str(target),
    ]
    _check(_run_git(args, cwd=None, token=token, auth_url=auth_url, safe_directory=safe_directory), ["git", *args])


def fetch_prune(
    repo_dir: Path,
    *,
    token: str | None,
    remote_url: str | None = None,
    auth_url: str | None = None,
    safe_directory: Path | None = None,
) -> None:
    """Refresh `refs/remotes/origin/*` on the shared pool clone.

    When `remote_url` is supplied the fetch bypasses on-disk `origin` and uses
    an explicit branch refspec so checkout and push-lease logic still see
    fresh `refs/remotes/origin/*`.
    """
    _prune_missing_alternates(repo_dir)
    last_proc: subprocess.CompletedProcess[str] | None = None
    extra_env = _explicit_remote_env(remote_url, cwd=repo_dir)
    args = (
        ["fetch", "--prune", "origin"]
        if remote_url is None
        else [
            "fetch",
            "--prune",
            "--no-tags",
            "--filter=blob:none",
            remote_url,
            "+refs/heads/*:refs/remotes/origin/*",
        ]
    )
    for _ in range(_FETCH_PRUNE_REPAIR_ATTEMPTS):
        proc = _run_git(
            args,
            cwd=repo_dir,
            token=token,
            auth_url=auth_url,
            extra_env=extra_env,
            safe_directory=safe_directory,
        )
        if proc.returncode == 0:
            return
        last_proc = proc
        output = f"{proc.stderr}\n{proc.stdout}"
        if not _repair_fetch_prune_failure(repo_dir, output):
            _check(proc, ["git", *args])
    assert last_proc is not None
    _check(last_proc, ["git", *args])


def _backfill_tip_blobs(
    repo_dir: Path,
    rev: str,
    remote: str,
    *,
    token: str | None,
    auth_url: str | None,
    extra_env: Mapping[str, str] | None,
    safe_directory: Path | None,
) -> subprocess.CompletedProcess[str] | None:
    """Fetch the blobs of ``rev``'s tree that the blob:none pool lacks.

    A checkout of ``rev`` then never needs a lazy promisor fetch, which in
    proxy-transport deployments runs in the orchestrator without a PAT and
    dies (oh-my-pi#1818). Only the tip tree is materialized, not ``rev``'s
    history, so the transfer is the files changed since the pool last saw
    them. Returns the fetch result, or ``None`` when nothing was missing.

    Raises ``GitCommandError`` if ``rev`` cannot be walked locally.
    """
    listing = ["rev-list", "--objects", "--missing=print", "--no-object-names", "-n1", rev]
    walked = _check(_run_git(listing, cwd=repo_dir, token=None, safe_directory=safe_directory), ["git", *listing])
    missing = [line[1:] for line in walked.stdout.splitlines() if line.startswith("?")]
    if not missing:
        return None
    # Same request git's own lazy fetch sends: explicit object ids (served
    # regardless of the filter), no negotiation, no ref updates.
    args = [
        "-c",
        "fetch.negotiationAlgorithm=noop",
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--recurse-submodules=no",
        "--filter=blob:none",
        "--stdin",
        remote,
    ]
    return _run_git(
        args,
        cwd=repo_dir,
        token=token,
        auth_url=auth_url,
        extra_env=extra_env,
        safe_directory=safe_directory,
        input="\n".join(missing) + "\n",
    )


def fetch_ref(
    repo_dir: Path,
    ref: str,
    *,
    token: str | None,
    remote_url: str | None = None,
    auth_url: str | None = None,
    safe_directory: Path | None = None,
) -> None:
    """Fetch ``<ref>`` from origin AND materialize the blobs of its tree.

    Callers invoke this immediately before a ``git worktree add`` / checkout
    that needs the working-tree contents, so those blobs MUST be present after
    this returns. ``<repo_dir>`` is typically a ``--filter=blob:none`` partial
    clone, so the ref fetch itself brings commits and trees only;
    :func:`_backfill_tip_blobs` then fetches exactly the missing blobs of the
    tip. (An earlier ``--refetch --no-filter`` did the same job by re-downloading
    and re-indexing the ref's entire history on every call.) The on-disk
    partial-clone config is untouched, so ``fetch_prune`` stays cheap.

    Best-effort: a failure is logged and swallowed because the caller still
    attempts the checkout, and a stale-ref worktree add surfaces a more
    actionable error than this fetch ever could.
    """
    remote = remote_url or "origin"
    extra_env = _explicit_remote_env(remote_url, cwd=repo_dir)
    args = ["fetch", "--no-tags", remote, _branch_refspec(ref) if remote_url else ref]
    proc = _run_git(
        args,
        cwd=repo_dir,
        token=token,
        auth_url=auth_url,
        extra_env=extra_env,
        safe_directory=safe_directory,
    )
    if proc.returncode == 0:
        try:
            backfill = _backfill_tip_blobs(
                repo_dir,
                "FETCH_HEAD",
                remote,
                token=token,
                auth_url=auth_url,
                extra_env=extra_env,
                safe_directory=safe_directory,
            )
        except GitCommandError as exc:
            log.debug("fetch_ref blob backfill failed", extra={"ref": ref, "stderr": exc.stderr})
            return
        if backfill is None or backfill.returncode == 0:
            return
        proc = backfill
    log.debug(
        "fetch_ref non-fatal failure",
        extra={"ref": ref, "stderr": proc.stderr},
    )


_UNSAFE_REF_BODY_RE = re.compile(r"[\x00-\x20\x7f~^:?*\[\\]")


def validate_fetch_ref(ref: str) -> str:
    """Accept Git-valid branch names minus refspec/option-injectable characters."""
    body = ref.removeprefix("refs/heads/")
    if (
        not body
        or body.startswith(("-", "/"))
        or body.endswith(("/", ".", ".lock"))
        or "//" in body
        or ".." in body
        or "@{" in body
        or body == "@"
        or any(part.startswith(".") or part.endswith(".lock") for part in body.split("/"))
        or _UNSAFE_REF_BODY_RE.search(body)
    ):
        raise ValueError("invalid ref")
    return ref


def fetch_pr_head(
    repo_dir: Path,
    pr_number: int,
    *,
    token: str | None,
    remote_url: str | None = None,
    auth_url: str | None = None,
    safe_directory: Path | None = None,
    head_ref: str | None = None,
    head_sha: str | None = None,
    same_repo: bool = False,
) -> None:
    """Fetch the PR head, falling back to a verified same-repo branch.

    Immediately followed by ``git worktree add --detach FETCH_HEAD`` for PR
    review checkouts, so the head's tree blobs are backfilled the same way as
    :func:`fetch_ref`; without them the worktree-add triggers a promisor lazy
    fetch that fails under proxy-transport deployments (oh-my-pi#1818).

    Raises ``GitCommandError`` when fetching, SHA verification, or backfill fails.
    """
    if pr_number <= 0:
        raise ValueError(f"invalid pr_number={pr_number!r}")
    remote = remote_url or "origin"
    extra_env = _explicit_remote_env(remote_url, cwd=repo_dir)
    ref = f"refs/pull/{pr_number}/head" if remote_url else f"pull/{pr_number}/head"
    args = ["fetch", "--no-tags", remote, ref]
    try:
        _check(
            _run_git(
                args,
                cwd=repo_dir,
                token=token,
                auth_url=auth_url,
                extra_env=extra_env,
                safe_directory=safe_directory,
            ),
            ["git", *args],
        )
    except GitCommandError as exc:
        # The fallback fetches a branch named by the (webhook-supplied) PR
        # payload, so it is only eligible when we can verify the result:
        # same-repo PR, present head ref, present head SHA. Anything else
        # keeps the original failure.
        if (
            "couldn't find remote ref" not in exc.stderr
            or not same_repo
            or not head_ref
            or not head_sha
        ):
            raise
        validate_fetch_ref(head_ref)
        log.warning("PR head ref unavailable; fetching same-repo branch", extra={"pr": pr_number, "head_ref": head_ref})
        args = ["fetch", "--no-tags", remote, "--", f"refs/heads/{head_ref}"]
        try:
            _check(
                _run_git(
                    args,
                    cwd=repo_dir,
                    token=token,
                    auth_url=auth_url,
                    extra_env=extra_env,
                    safe_directory=safe_directory,
                ),
                ["git", *args],
            )
        except GitCommandError as fallback_exc:
            raise GitCommandError(
                fallback_exc.cmd,
                fallback_exc.returncode,
                fallback_exc.stdout,
                f"{exc.stderr}\nBranch fallback failed: {fallback_exc.stderr}",
            ) from fallback_exc
        probe_args = ["rev-parse", "FETCH_HEAD"]
        probe = _run_git(
            probe_args,
            cwd=repo_dir,
            token=token,
            auth_url=auth_url,
            extra_env=extra_env,
            safe_directory=safe_directory,
        )
        _check(probe, ["git", *probe_args])
        if probe.stdout.strip() != head_sha:
            raise GitCommandError(
                ["git", *probe_args],
                1,
                probe.stdout,
                f"PR head SHA mismatch: expected {head_sha}, fetched {probe.stdout.strip()}",
            )
    backfill = _backfill_tip_blobs(
        repo_dir,
        "FETCH_HEAD",
        remote,
        token=token,
        auth_url=auth_url,
        extra_env=extra_env,
        safe_directory=safe_directory,
    )
    if backfill is not None:
        _check(backfill, ["git", "fetch", "--stdin", remote])


@dataclass(slots=True, frozen=True)
class PushResult:
    head: str
    branch: str


@dataclass(slots=True, frozen=True)
class DirtyState:
    """Summary of the workspace's uncommitted + unpushed state.

    `uncommitted` counts entries from `git status --porcelain`. `unpushed`
    counts commits in `HEAD` not reachable from any `origin/*` ref — i.e.
    commits that would be lost if the workspace were thrown away. `summary`
    is a human-friendly multi-line description for embedding in a reminder
    prompt; empty when both counts are zero.
    """

    uncommitted: int
    unpushed: int
    summary: str

    @property
    def is_dirty(self) -> bool:
        return self.uncommitted > 0 or self.unpushed > 0


class HeadDriftError(GitCommandError):
    """Raised when `expected_head` no longer matches the current HEAD.

    Defends against an attacker landing a commit between the orchestrator's
    preflight gates and the actual push.
    """


def rev_parse_head(
    repo_dir: Path,
    *,
    safe_directory: Path | None = None,
    user: int | None = None,
    group: int | None = None,
    extra_groups: list[int] | tuple[int, ...] | None = None,
    umask: int | None = None,
) -> str:
    """Return the SHA of HEAD or raise GitCommandError."""
    args = ["rev-parse", "HEAD"]
    proc = _run_git(
        args,
        cwd=repo_dir,
        token=None,
        safe_directory=safe_directory,
        user=user,
        group=group,
        extra_groups=extra_groups,
        umask=umask,
    )
    if proc.returncode != 0:
        raise GitCommandError(["git", *args], proc.returncode, proc.stdout, proc.stderr)
    return proc.stdout.strip()


def inspect_dirty_state(
    repo_dir: Path,
    *,
    slot_uid: int | None = None,
    safe_directory: Path | None = None,
) -> DirtyState:
    """Probe the worktree at `repo_dir` for uncommitted/unpushed work.

    Returns a {@link DirtyState}. Errors from the underlying git invocations
    are swallowed — the caller treats "we couldn't tell" as clean so a broken
    git binary can't pin the agent in a reminder loop forever.
    """
    slot_kwargs = _slot_subprocess_kwargs(slot_uid)
    uncommitted = 0
    uncommitted_sample: list[str] = []
    status = _run_git(
        ["status", "--porcelain=v1", "--untracked-files=normal"],
        cwd=repo_dir,
        token=None,
        safe_directory=safe_directory,
        **slot_kwargs,
    )
    if status.returncode == 0 and status.stdout.strip():
        lines = status.stdout.splitlines()
        uncommitted = len(lines)
        uncommitted_sample = lines[:10]

    unpushed = 0
    unpushed_sample: list[str] = []
    count = _run_git(
        ["rev-list", "--count", "HEAD", "--not", "--remotes=origin"],
        cwd=repo_dir,
        token=None,
        safe_directory=safe_directory,
        **slot_kwargs,
    )
    if count.returncode == 0:
        try:
            unpushed = int(count.stdout.strip() or "0")
        except ValueError:
            unpushed = 0
    if unpushed > 0:
        log_proc = _run_git(
            ["log", f"--max-count={min(unpushed, 5)}", "--oneline", "HEAD", "--not", "--remotes=origin"],
            cwd=repo_dir,
            token=None,
            safe_directory=safe_directory,
            **slot_kwargs,
        )
        if log_proc.returncode == 0:
            unpushed_sample = [line for line in log_proc.stdout.splitlines() if line.strip()]

    if uncommitted == 0 and unpushed == 0:
        return DirtyState(uncommitted=0, unpushed=0, summary="")

    parts: list[str] = []
    if uncommitted:
        more = f"\n… and {uncommitted - len(uncommitted_sample)} more" if uncommitted > len(uncommitted_sample) else ""
        parts.append(f"Uncommitted changes ({uncommitted}):\n" + "\n".join(uncommitted_sample) + more)
    if unpushed:
        log_text = "\n".join(unpushed_sample) if unpushed_sample else "(no log available)"
        parts.append(f"Unpushed commits ({unpushed}):\n{log_text}")
    return DirtyState(uncommitted=uncommitted, unpushed=unpushed, summary="\n\n".join(parts))


def push(
    repo_dir: Path,
    *,
    branch: str,
    expected_head: str | None,
    token: str | None,
    remote_url: str | None = None,
    auth_url: str | None = None,
    slot_uid: int | None = None,
    safe_directory: Path | None = None,
) -> PushResult:
    """Push `HEAD` with a lease, optionally to an explicit remote URL.

    The lease is pinned to whatever SHA the local `refs/remotes/origin/<branch>`
    currently records — i.e. what the workspace last fetched. The push only
    succeeds if origin's `<branch>` still matches that SHA, so a parallel
    writer to the same ref (between our last fetch and this push) is detected
    and refused even when the push is a fast-forward of HEAD. For a brand-new
    branch the local remote-tracking ref is absent, so the lease expects "no
    ref on origin" (empty expected value).

    `--force-with-lease` (vs plain `--force`) lets us recover from local
    history rewrites (e.g. the agent doing `git commit --amend --reset-author
    --no-edit` to fix author identity) while still refusing the push if origin
    has moved since our last fetch — i.e. it never clobbers work the bot
    didn't see.

    When `expected_head` is supplied, this verifies the *local* HEAD matches
    before pushing — anything else means an unexpected commit raced in inside
    our own worktree between the orchestrator's preflight and this call, and
    the push is aborted with `HeadDriftError`. This is a separate concern from
    `--force-with-lease`, which compares against the remote ref.
    """
    slot_kwargs = _slot_subprocess_kwargs(slot_uid)
    git_safe_directory = safe_directory
    if git_safe_directory is None and slot_kwargs:
        git_safe_directory = repo_dir

    head = rev_parse_head(repo_dir, safe_directory=git_safe_directory, **slot_kwargs)
    if expected_head and head != expected_head:
        raise HeadDriftError(
            ["git", "push"],
            128,
            "",
            f"HEAD changed since preflight ({expected_head[:12]} → {head[:12]}); aborting push.",
        )
    # Probe the local remote-tracking ref. Missing → first push; we pin the
    # lease to the empty value so the push only succeeds if origin still has
    # no `<branch>`. Present → pin to that SHA.
    probe = _run_git(
        ["rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{branch}"],
        cwd=repo_dir,
        token=None,
        safe_directory=git_safe_directory,
        **slot_kwargs,
    )
    expected_remote = probe.stdout.strip() if probe.returncode == 0 else ""
    if remote_url is None:
        push_extra_env: dict[str, str] | None = None
        origin = _run_git(
            ["remote", "get-url", "origin"], cwd=repo_dir, token=None, safe_directory=git_safe_directory, **slot_kwargs
        )
        if origin.returncode == 0:
            local_remote = _local_remote_safe_directory(origin.stdout, cwd=repo_dir)
            if local_remote is not None:
                push_extra_env = {}
                _append_safe_directory(push_extra_env, local_remote)
        destination = "origin"
        refspec = branch
        set_upstream = True
    else:
        push_extra_env = _explicit_remote_env(remote_url, cwd=repo_dir)
        destination = remote_url
        refspec = f"HEAD:refs/heads/{branch}"
        set_upstream = False
    lease = f"--force-with-lease=refs/heads/{branch}:{expected_remote}"
    args = ["push"]
    if token:
        args.append("--no-verify")
    args.append(lease)
    if set_upstream:
        args.append("--set-upstream")
    args.extend([destination, refspec])
    _check(
        _run_git(
            args,
            cwd=repo_dir,
            token=token,
            auth_url=auth_url,
            extra_env=push_extra_env,
            safe_directory=git_safe_directory,
            **slot_kwargs,
        ),
        ["git", *args],
    )
    if remote_url is not None:
        update = _run_git(
            ["update-ref", f"refs/remotes/origin/{branch}", head],
            cwd=repo_dir,
            token=None,
            safe_directory=git_safe_directory,
            **slot_kwargs,
        )
        if update.returncode != 0:
            log.warning(
                "failed to refresh remote-tracking ref after explicit-url push",
                extra={"repo_dir": str(repo_dir), "branch": branch, "stderr": update.stderr[:500]},
            )
    return PushResult(head=head, branch=branch)


def push_release(
    repo_dir: Path,
    *,
    branch: str,
    tag: str,
    expected_head: str,
    token: str | None,
    remote_url: str | None = None,
    auth_url: str | None = None,
    slot_uid: int | None = None,
    safe_directory: Path | None = None,
) -> PushResult:
    """Atomically push a release branch and force its tag to the same commit."""
    slot_kwargs = _slot_subprocess_kwargs(slot_uid)
    git_safe_directory = safe_directory
    if git_safe_directory is None and slot_kwargs:
        git_safe_directory = repo_dir
    head = rev_parse_head(repo_dir, safe_directory=git_safe_directory, **slot_kwargs)
    if head != expected_head:
        raise HeadDriftError(
            ["git", "push"],
            128,
            "",
            f"HEAD changed since preflight ({expected_head[:12]} → {head[:12]}); aborting push.",
        )
    if remote_url is None:
        push_extra_env: dict[str, str] | None = None
        origin = _run_git(
            ["remote", "get-url", "origin"],
            cwd=repo_dir,
            token=None,
            safe_directory=git_safe_directory,
            **slot_kwargs,
        )
        if origin.returncode == 0:
            local_remote = _local_remote_safe_directory(origin.stdout, cwd=repo_dir)
            if local_remote is not None:
                push_extra_env = {}
                _append_safe_directory(push_extra_env, local_remote)
        destination = "origin"
    else:
        push_extra_env = _explicit_remote_env(remote_url, cwd=repo_dir)
        destination = remote_url
    args = ["push", "--atomic"]
    if token:
        args.append("--no-verify")
    args.extend(
        [
            destination,
            f"refs/heads/{branch}:refs/heads/{branch}",
            f"+{expected_head}:refs/tags/{tag}",
        ]
    )
    _check(
        _run_git(
            args,
            cwd=repo_dir,
            token=token,
            auth_url=auth_url,
            extra_env=push_extra_env,
            safe_directory=git_safe_directory,
            **slot_kwargs,
        ),
        ["git", *args],
    )
    return PushResult(head=head, branch=branch)


__all__ = [
    "AUTH_ENV_VAR",
    "DirtyState",
    "GitCommandError",
    "HeadDriftError",
    "PushResult",
    "clone",
    "fetch_pr_head",
    "fetch_prune",
    "fetch_ref",
    "inspect_dirty_state",
    "push",
    "push_release",
    "redact_credentials",
    "rev_parse_head",
]
