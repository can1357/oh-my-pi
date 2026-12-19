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
import shutil
import stat
import subprocess
import tempfile
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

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


# Robomp runs its own git in pool clones as this user, never as root. Like the
# slots it is in the `omp` group and runs git with umask 002. It owns only
# what robomp hands it (a new pool directory, a new checkout directory, which
# robomp then hands on to the slot) and the files its git creates. The
# container entrypoint creates it as `omp-git`. A slot that puts a link in
# place of a pool entry can then lead that git's writes only to what a slot
# can write anyway.
POOL_GIT_UID = 1999
POOL_GIT_GID = 1999


def pool_git_identity() -> dict[str, Any]:
    """Return `subprocess` identity kwargs for robomp's own git in a pool clone.

    Running as root on Linux, as robomp must to run slots, that git runs as
    `POOL_GIT_UID` in groups `POOL_GIT_GID` and `omp`, with umask 002 so the
    slots can write what it creates. Otherwise it runs as robomp itself.
    """
    if platform.system() != "Linux" or os.geteuid() != 0:
        return {}
    return {"user": POOL_GIT_UID, "group": POOL_GIT_GID, "extra_groups": [_SHARED_OMP_GID], "umask": 0o002}


def _append_config(env: dict[str, str], key: str, value: str) -> None:
    count = int(env.get("GIT_CONFIG_COUNT", "0"))
    env[f"GIT_CONFIG_KEY_{count}"] = key
    env[f"GIT_CONFIG_VALUE_{count}"] = value
    env["GIT_CONFIG_COUNT"] = str(count + 1)


def _append_safe_directory(env: dict[str, str], repo_dir: Path) -> None:
    _append_config(env, "safe.directory", str(repo_dir))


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
    pool: bool = False,
    as_pool_user: bool = False,
) -> subprocess.CompletedProcess[str]:
    """Run `git <args>` with optional PAT injection via `--config-env`.

    When `auth_url` is supplied, the PAT header is scoped to that exact
    HTTPS URL (`http.<url>.extraHeader`) and git is restricted to the HTTPS
    transport. That keeps a token-bearing invocation from handing the header
    to another host, following `url.*.insteadOf` to `ext::`/ssh/file helpers,
    or running workspace hooks with the token in the environment.

    `pool=True` marks `cwd` as a shared pool clone: git then runs with
    `robomp_git_env(cwd)`, so it reads no config, hooks or attributes a slot
    can write, and as the pool-git user (`pool_git_identity`). `as_pool_user`
    alone gives the identity without the env (a fresh `clone`).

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
    if pool:
        if cwd is None:
            raise ValueError("pool=True needs cwd to be the pool clone")
        env.update(robomp_git_env(cwd))
    elif as_pool_user:
        env.update(_NO_GLOBAL_GIT_CONFIG)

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
    if pool or as_pool_user:
        subprocess_kwargs.update(pool_git_identity())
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


def _git_dir(repo_dir: Path) -> Path | None:
    dot_git = repo_dir / ".git"
    if dot_git.is_dir():
        return dot_git
    if dot_git.is_file():
        try:
            text = dot_git.read_text(encoding="utf-8").strip()
        except OSError:
            return None
        prefix = "gitdir:"
        if not text.startswith(prefix):
            return None
        git_dir = Path(text[len(prefix) :].strip())
        return git_dir if git_dir.is_absolute() else (repo_dir / git_dir).resolve()
    if (repo_dir / "HEAD").exists() and (repo_dir / "objects").is_dir():
        return repo_dir
    return None


# ---------- robomp's own git config for pool clones and their checkouts ----------
#
# The slots share each pool clone's git metadata through the `omp` group: the
# container entrypoint makes everything under `_pool` group-writable at boot,
# and `sandbox._share_git_metadata_with_slots` keeps the pool's git dir and its
# `config`, refs, reflogs and worktree registrations group-writable. A slot can
# therefore write the pool's `config`, create files in its git dir (a
# `commondir` there sends git to another directory), and replace its `hooks/`
# and `info/`. Git reads a repository's config from `$GIT_COMMON_DIR/config`,
# its hooks from `$GIT_COMMON_DIR/hooks` and its attributes from
# `$GIT_COMMON_DIR/info/attributes`, in the pool and in every checkout of it. A
# git that robomp runs with the pool's git dir as its common dir runs whatever
# a slot set there: `core.fsmonitor`, `core.hooksPath`, a filter driver,
# `core.sshCommand`.
#
# So robomp's own git in a pool clone, or in a checkout of one that it does
# not run as the slot, gets `GIT_COMMON_DIR` set to a directory that only the
# owner of robomp's root can write (`_ensure_robomp_git_dir`). That directory
# holds a `config` robomp writes itself, and links to what robomp and the
# slots share: the object store, refs, reflogs, worktree registrations, the
# shallow list, and gc's lock and log files (`gc.pid`, `gc.log`, so robomp's
# gc and the slots' gc exclude each other). It has no `hooks`, `info`,
# `remotes`, `branches` or `modules`.
# Git reads no config, hooks or attributes from the linked entries. (A worktree
# registration's `config.worktree` is read only when the common config sets
# `extensions.worktreeConfig`, and robomp's config does not.) With
# `GIT_COMMON_DIR` set, git ignores a `commondir` file in `GIT_DIR`.
#
# A slot can still replace a linked entry, a file or directory inside one, or
# a file in the pool's git dir (`FETCH_HEAD`, `index`) with a link, and git
# writes through such links. That is why robomp's git there runs as the
# pool-git user (`pool_git_identity`) and never writes robomp's own directory:
# a link can lead its writes only to what a slot can write anyway. Robomp's own
# writes in the pool (`_prune_missing_alternates`, `reset_shared_origin_url`,
# `_make_shared_dirs`) open each path component from the pool clone down
# without following a link, and rename files in place through those fds.

_ROBOMP_GIT_ROOT = ".robomp-git"
_SHARED_GIT_ENTRIES = ("objects", "refs", "packed-refs", "logs", "worktrees", "shallow", "gc.pid", "gc.log")

# Robomp's own git reads no global config: `GIT_CONFIG_GLOBAL` covers
# `~/.gitconfig` and `$XDG_CONFIG_HOME/git/config`, and `XDG_CONFIG_HOME`
# the global attributes and ignore files.
_NO_GLOBAL_GIT_CONFIG = {"GIT_CONFIG_GLOBAL": os.devnull, "XDG_CONFIG_HOME": os.devnull}


def robomp_git_dir(repo_dir: Path) -> Path:
    """Return robomp's own git common dir for ``repo_dir``.

    ``repo_dir`` is a pool clone (``<root>/_pool/<key>``) or a checkout
    (``<root>/<workspace>/repo``). The directory is
    ``<root>/.robomp-git/_pool/<key>`` or ``<root>/.robomp-git/<workspace>/repo``:
    beside ``_pool`` and the workspaces, not under them.
    """
    return repo_dir.parent.parent / _ROBOMP_GIT_ROOT / repo_dir.parent.name / repo_dir.name


def robomp_git_env(repo_dir: Path, *, origin_url: str | None = None) -> dict[str, str]:
    """Env overlay for robomp's own git in ``repo_dir``, a pool clone or a checkout of one.

    Sets ``GIT_DIR``, ``GIT_COMMON_DIR`` (:func:`robomp_git_dir`) and, unless
    ``repo_dir`` is bare, ``GIT_WORK_TREE``; turns off the global config
    (``_NO_GLOBAL_GIT_CONFIG``). Robomp writes its config there when it is
    missing, with the credential-free ``remote.origin.url`` values of the
    repository's own config. Given ``origin_url`` (a fresh clone, or
    ``SandboxManager._reset_origin_url``), it rewrites the config with that
    origin instead.
    """
    dot_git = repo_dir / ".git"
    try:
        dot_git_mode: int | None = os.lstat(dot_git).st_mode
    except FileNotFoundError:
        dot_git_mode = None
    checkout = dot_git_mode is not None and stat.S_ISREG(dot_git_mode)
    if checkout:
        # A checkout's `.git` file and its registration's `commondir` are the
        # slot's to write; they choose only `GIT_DIR` (the checkout's HEAD and
        # index) and where the links point.
        git_dir = _gitfile_target(repo_dir)
        common_dir = _linked_common_dir(git_dir)
    elif dot_git_mode is None and (repo_dir / "HEAD").exists():
        git_dir = common_dir = repo_dir
    else:
        git_dir = common_dir = dot_git
    own_dir = _ensure_robomp_git_dir(
        repo_dir, common_dir, bare=git_dir == repo_dir, pool=not checkout, origin_url=origin_url
    )
    env = {"GIT_DIR": str(git_dir), "GIT_COMMON_DIR": str(own_dir), **_NO_GLOBAL_GIT_CONFIG}
    if git_dir != repo_dir:
        env["GIT_WORK_TREE"] = str(repo_dir)
    return env


def point_worktree_at_pool(pool_dir: Path, repo_dir: Path) -> None:
    """Make the checkout ``git worktree add`` just created name the pool's git dir.

    Run with :func:`robomp_git_env`, ``git worktree add`` writes the checkout's
    ``.git`` file as ``gitdir: <robomp's own dir>/worktrees/<name>``. The
    slot's git must use the pool's git dir instead, whose config the slot can
    write. The registration itself is in the pool (``worktrees`` is a linked
    entry), so the file is rewritten to name ``<pool>/.git/worktrees/<name>``.
    ``repo_dir`` and its ``.git`` are opened without following a link.
    """
    own_dir = robomp_git_dir(pool_dir)
    prefixes = {f"{own_dir}/worktrees/", f"{os.path.realpath(own_dir)}/worktrees/"}
    try:
        dir_fd = _open_dir_nofollow(repo_dir)
    except FileNotFoundError:
        return
    try:
        try:
            fd = os.open(".git", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
        except FileNotFoundError:
            return
        with os.fdopen(fd, encoding="utf-8") as fh:
            target = fh.read().strip().removeprefix("gitdir:").strip()
        name = next((target[len(p) :] for p in prefixes if target.startswith(p)), None)
        if not name or "/" in name:
            return
        tmp = f".git.{os.urandom(8).hex()}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=dir_fd)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(f"gitdir: {pool_dir / '.git' / 'worktrees' / name}\n")
        os.replace(tmp, ".git", src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    finally:
        os.close(dir_fd)


def reset_shared_origin_url(pool_dir: Path, url: str) -> None:
    """Set ``remote.origin.url`` to ``url`` in the pool's own ``config``, the slots' copy.

    Robomp reads the file through its git dir's fd (`_open_git_dir_nofollow`),
    edits a copy in its own dir with ``git config --file`` (see
    `_plain_config_env`) and renames the copy over ``config`` through the same
    fd, so a link a slot puts in place of the pool, its ``.git`` or ``config``
    is never followed. Skips a ``config`` that is not a regular file.
    """
    git_fd = _open_git_dir_nofollow(pool_dir)
    if git_fd is None:
        return
    try:
        try:
            fd = os.open("config", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=git_fd)
        except OSError:
            return
        with os.fdopen(fd, "rb") as fh:
            shared_stat = os.fstat(fh.fileno())
            if not stat.S_ISREG(shared_stat.st_mode):
                return
            content = fh.read()
        own_dir = robomp_git_dir(pool_dir)
        fd, tmp = tempfile.mkstemp(dir=own_dir, prefix="shared-config.", suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(content)
            args = ["config", "--file", tmp, "--replace-all", "remote.origin.url", url]
            proc = subprocess.run(
                ["git", *args],
                cwd=own_dir,
                env=_plain_config_env(own_dir),
                check=False,
                capture_output=True,
                text=True,
                timeout=_DEFAULT_GIT_TIMEOUT_SECONDS,
            )
            _check(proc, ["git", *args])
            os.chmod(tmp, stat.S_IMODE(shared_stat.st_mode))
            if os.geteuid() == 0:
                os.chown(tmp, shared_stat.st_uid, shared_stat.st_gid)
            own_fd = _open_dir_nofollow(own_dir)
            try:
                os.replace(os.path.basename(tmp), "config", src_dir_fd=own_fd, dst_dir_fd=git_fd)
            finally:
                os.close(own_fd)
        finally:
            if os.path.lexists(tmp):
                os.unlink(tmp)
    finally:
        os.close(git_fd)


def _open_dir_nofollow(name: str | Path, *, dir_fd: int | None = None) -> int:
    """Open a directory without following a link in place of it; raise if it is not one.

    Not with ``O_DIRECTORY``: with it, some kernels (gVisor) follow a link
    despite ``O_NOFOLLOW``. ``O_NONBLOCK`` keeps a FIFO put there from
    blocking the open.
    """
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    if not stat.S_ISDIR(os.fstat(fd).st_mode):
        os.close(fd)
        raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), str(name))
    return fd


def _open_git_dir_nofollow(repo_dir: Path) -> int | None:
    """Open ``repo_dir``'s git dir without following a link; ``None`` if that fails.

    The git dir is ``.git``, or ``repo_dir`` itself when bare. The directory
    holding ``repo_dir`` (``_pool`` in robomp's root) is not the slots' to
    replace; ``repo_dir`` and ``.git`` are, so each is opened with
    ``O_NOFOLLOW``. The caller closes the returned fd.
    """
    try:
        top = _open_dir_nofollow(repo_dir)
    except OSError:
        return None
    try:
        git_fd = _open_dir_nofollow(".git", dir_fd=top)
    except FileNotFoundError:
        try:
            os.stat("HEAD", dir_fd=top, follow_symlinks=False)
        except OSError:
            os.close(top)
            return None
        return top
    except OSError:
        os.close(top)
        return None
    os.close(top)
    return git_fd


def _read_small_regular_file(path: Path) -> str | None:
    """Read a short file a slot may control, without following a link or waiting on a FIFO."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    with os.fdopen(fd, "rb") as fh:
        if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
            return None
        return fh.read(4096).decode("utf-8", errors="replace").strip()


def _gitfile_target(repo_dir: Path) -> Path:
    dot_git = repo_dir / ".git"
    text = _read_small_regular_file(dot_git) or ""
    prefix = "gitdir:"
    if not text.startswith(prefix):
        return dot_git
    target = Path(text[len(prefix) :].strip())
    return target if target.is_absolute() else (repo_dir / target).resolve()


def _linked_common_dir(git_dir: Path) -> Path:
    raw = _read_small_regular_file(git_dir / "commondir")
    if not raw:
        return git_dir
    common = Path(raw)
    return common if common.is_absolute() else (git_dir / common).resolve()


def check_robomp_root(root: Path) -> os.stat_result:
    """Refuse robomp's root ``root`` if a slot could replace what robomp keeps there, and return its stat.

    Running as root, robomp refuses a root that others can write, or that its
    group can write when that group is not gid 0. Only root is in gid 0 in
    robomp's image: ``entrypoint.sh`` puts the slots and the pool-git user in
    groups of their own and ``omp`` and makes no other member of gid 0, and
    robomp runs them with those groups alone. The entrypoint makes the image's
    ``/data/workspaces`` ``0755 root:root``. `SandboxManager` checks its root
    once when it starts, so a bad root fails at boot, and
    `_ensure_robomp_git_dir` checks it again before each git robomp runs there.
    """
    root_stat = os.stat(root)
    group_can_write = root_stat.st_mode & stat.S_IWGRP and root_stat.st_gid != 0
    if os.geteuid() == 0 and (root_stat.st_mode & stat.S_IWOTH or group_can_write):
        raise RuntimeError(f"robomp's root {root} must not be writable by others, nor by a group other than gid 0")
    return root_stat


def _ensure_robomp_git_dir(repo_dir: Path, common_dir: Path, *, bare: bool, pool: bool, origin_url: str | None) -> Path:
    """Create or check robomp's own common dir for ``repo_dir`` and return it.

    Robomp's root (``repo_dir.parent.parent``) is where trust starts
    (`check_robomp_root`). Below it, ``.robomp-git``, its subdirectory and the
    common dir itself are made with ``mkdir`` (which does not follow a link),
    opened with ``O_NOFOLLOW``, and must be directories that group and others
    cannot write, owned by the root's owner when robomp is root, else by
    robomp's own uid (a root robomp writes through its group is not its own);
    robomp adds read and search bits for all where they are missing, so the
    pool-git user can read them. Only that owner and root can create, replace
    or write anything in them.
    """
    root = repo_dir.parent.parent
    root_stat = check_robomp_root(root)
    owner = root_stat.st_uid if os.geteuid() == 0 else os.geteuid()
    own_dir = robomp_git_dir(repo_dir)
    for path in (own_dir.parent.parent, own_dir.parent, own_dir):
        _ensure_owner_writable_dir(path, owner=owner)
    if pool:
        _hand_pool_to_pool_git_user(repo_dir, own_dir)
        _make_shared_dirs(repo_dir)
    for name in _SHARED_GIT_ENTRIES:
        _ensure_link(own_dir / name, common_dir / name)
    if origin_url is not None:
        _write_robomp_git_config(own_dir, bare=bare, origin_urls=[origin_url])
        return own_dir
    config = own_dir / "config"
    try:
        config_stat = os.lstat(config)
    except FileNotFoundError:
        urls = _config_origin_urls(common_dir / "config", cwd=own_dir)
        _write_robomp_git_config(own_dir, bare=bare, origin_urls=urls)
    else:
        if not stat.S_ISREG(config_stat.st_mode):
            raise RuntimeError(f"{config} is not a regular file")
        if config_stat.st_mode & 0o044 != 0o044:
            os.chmod(config, stat.S_IMODE(config_stat.st_mode) | 0o044)
    return own_dir


def _ensure_owner_writable_dir(path: Path, *, owner: int) -> None:
    try:
        os.mkdir(path, 0o755)
    except FileExistsError:
        pass
    try:
        fd = _open_dir_nofollow(path)
    except OSError as exc:
        raise RuntimeError(f"{path} must be a directory that only uid {owner} can write") from exc
    try:
        st = os.fstat(fd)
        if st.st_uid != owner or st.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
            raise RuntimeError(f"{path} must be a directory that only uid {owner} can write")
        if st.st_mode & 0o055 != 0o055:
            os.fchmod(fd, stat.S_IMODE(st.st_mode) | 0o055)
    finally:
        os.close(fd)


# Robomp's mark, in its own git dir for a pool, that the pool is the pool-git
# user's (`_hand_pool_to_pool_git_user`).
_POOL_HANDED_OVER = "pool-handed-to-pool-git-user"


def _hand_pool_to_pool_git_user(repo_dir: Path, own_dir: Path) -> None:
    """Give the pool ``repo_dir`` to the pool-git user the first time robomp, as root, runs git there.

    Robomp ran its pool git as root before it ran it as `POOL_GIT_UID`, so a
    pool made then holds directories and files that only root can write, and
    the pool-git user's first fetch fails on them. So robomp gives every entry
    in the pool that uid 0 owns to `POOL_GIT_UID` and group `omp`, then leaves
    `_POOL_HANDED_OVER` in ``own_dir``, which only it can write: a pool is
    walked once, not on every fetch. A new clone is the pool-git user's
    already and gets the mark the same way. Only robomp's own pools,
    ``<root>/_pool/<key>``, are handed over, not any other repository that
    robomp's git runs in.

    The slots can write in the pool, so the walk changes only directories
    and regular files, each through an fd opened without following a link,
    never what a link names. A link, FIFO or socket needs no new owner: the
    pool-git user deletes or replaces it through its directory, which the
    walk gives it, so it stays as it is. A regular file with more than one
    link can be a root file that a slot linked into the pool, so it stays as
    it is and is logged.
    """
    if not pool_git_identity() or repo_dir.parent.name != "_pool":
        return
    marker = own_dir / _POOL_HANDED_OVER
    if os.path.lexists(marker):
        return
    try:
        top = _open_dir_nofollow(repo_dir)
    except OSError:
        return
    try:
        _hand_root_entries_to_pool_git_user(top, repo_dir)
    finally:
        os.close(top)
    os.close(os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o644))


def _hand_root_entries_to_pool_git_user(dir_fd: int, path: Path) -> None:
    """Give the directory open at ``dir_fd``, and each directory and regular file below it, to the pool-git user.

    Only what uid 0 owns; links, FIFOs and sockets stay as they are.
    """
    try:
        if os.fstat(dir_fd).st_uid == 0:
            os.fchown(dir_fd, POOL_GIT_UID, _SHARED_OMP_GID)
        names = os.listdir(dir_fd)
    except OSError as exc:
        log.warning(
            "could not give a pool directory to the pool-git user", extra={"path": str(path), "error": str(exc)}
        )
        return
    for name in names:
        try:
            st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
            if stat.S_ISDIR(st.st_mode):
                sub_fd = _open_dir_nofollow(name, dir_fd=dir_fd)
                try:
                    _hand_root_entries_to_pool_git_user(sub_fd, path / name)
                finally:
                    os.close(sub_fd)
            elif stat.S_ISREG(st.st_mode) and st.st_uid == 0:
                _hand_root_file_to_pool_git_user(dir_fd, name, path / name)
        except OSError as exc:
            # Gone or replaced since `listdir` or `stat`, say: the walk goes on.
            log.warning(
                "could not give a pool entry to the pool-git user", extra={"path": str(path / name), "error": str(exc)}
            )


def _hand_root_file_to_pool_git_user(dir_fd: int, name: str, path: Path) -> None:
    """Give the root-owned regular file ``name`` in ``dir_fd`` to the pool-git user, unless it has other links.

    The file is changed through an fd opened without following a link and
    checked again there, so a slot cannot swap another file in after the
    walk's `stat`. Nothing else is changed by name: not a link, a FIFO or a
    socket put there since.
    """
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=dir_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != 0:
            return
        if st.st_nlink > 1:
            log.warning("left a pool file with more than one link as it is", extra={"path": str(path)})
            return
        os.fchown(fd, POOL_GIT_UID, _SHARED_OMP_GID)
    finally:
        os.close(fd)


def _make_shared_dirs(repo_dir: Path) -> None:
    """Create the pool's ``logs`` and ``worktrees``: git cannot create them through a link.

    Each gets the owner, group and mode of the pool's git dir, so whoever can
    write that (the pool-git user, the slots) can write in them.
    """
    git_fd = _open_git_dir_nofollow(repo_dir)
    if git_fd is None:
        return
    try:
        git_stat = os.fstat(git_fd)
        for name in ("logs", "worktrees"):
            try:
                os.mkdir(name, 0o700, dir_fd=git_fd)
            except FileExistsError:
                continue
            fd = _open_dir_nofollow(name, dir_fd=git_fd)
            try:
                if os.geteuid() == 0:
                    os.fchown(fd, git_stat.st_uid, git_stat.st_gid)
                os.fchmod(fd, stat.S_IMODE(git_stat.st_mode))
            finally:
                os.close(fd)
    finally:
        os.close(git_fd)


def _ensure_link(link: Path, target: Path) -> None:
    want = str(target)
    try:
        if os.readlink(link) == want:
            return
        os.unlink(link)
    except FileNotFoundError:
        pass
    try:
        os.symlink(want, link)
    except FileExistsError:
        if os.readlink(link) != want:
            raise


def _plain_config_env(cwd: Path) -> dict[str, str]:
    """Env for ``git config --file`` on a file a slot may have written.

    With ``--file`` git reads and writes only that file and skips its
    includes; system and global config are off; and git looks for no
    repository above ``cwd``, robomp's own dir, which is not one. Nothing in
    the file can make that git run anything.
    """
    return {
        **_git_subprocess_env(),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_SYSTEM": os.devnull,
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_CEILING_DIRECTORIES": str(cwd.parent),
    }


def _config_origin_urls(config: Path, *, cwd: Path) -> list[str]:
    """Return the ``remote.origin.url`` values in ``config`` that carry no credentials.

    ``config`` is a slot's to replace with a link, so this git reads it as the
    pool-git user.
    """
    try:
        proc = subprocess.run(
            ["git", "config", "--file", str(config), "--get-all", "remote.origin.url"],
            cwd=cwd,
            env=_plain_config_env(cwd),
            check=False,
            capture_output=True,
            text=True,
            timeout=_DEFAULT_GIT_TIMEOUT_SECONDS,
            **pool_git_identity(),
        )
    except subprocess.TimeoutExpired:
        return []
    if proc.returncode != 0:
        return []
    urls = (line.strip() for line in proc.stdout.splitlines())
    return [url for url in urls if url and "@" not in urlparse(url).netloc]


def _quote_config_value(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _write_robomp_git_config(own_dir: Path, *, bare: bool, origin_urls: list[str]) -> None:
    """Write robomp's config for a pool: the settings `clone` gives every pool clone.

    The pool-git user cannot write this config, so nothing robomp's git does
    may need to: branches it creates get no upstream here (the slot writes the
    one `git worktree add -b` would have set into the slots' config,
    `SandboxManager.ensure_workspace`), and no git it runs collects garbage
    on its own; `fetch_prune` runs `git gc --auto` itself (`_gc_pool`). The
    slots' own git gcs the pool too.
    """
    lines = [
        "[core]",
        "\trepositoryformatversion = 1",
        "\tfilemode = true",
        f"\tbare = {'true' if bare else 'false'}",
        "\tlogallrefupdates = true",
        '[remote "origin"]',
        *(f"\turl = {_quote_config_value(url)}" for url in origin_urls),
        "\ttagOpt = --no-tags",
        "\tfetch = +refs/heads/*:refs/remotes/origin/*",
        "\tpromisor = true",
        "\tpartialclonefilter = blob:none",
        "[branch]",
        "\tautoSetupMerge = false",
        "[gc]",
        "\tauto = 0",
        "[maintenance]",
        "\tauto = false",
    ]
    fd, tmp = tempfile.mkstemp(dir=own_dir, prefix="config.", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        os.fchmod(fh.fileno(), 0o644)
        fh.write("\n".join(lines) + "\n")
    os.replace(tmp, own_dir / "config")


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

    The pool's git dir is the slots' to write, so robomp opens it, ``objects``,
    ``info`` and ``alternates`` without following a link, and writes the new
    file and renames it in place through the ``info`` directory's fd.
    """
    git_dir = _git_dir(repo_dir)
    git_fd = _open_git_dir_nofollow(repo_dir)
    if git_fd is None:
        return False
    try:
        if git_dir is None:
            return False
        try:
            objects_fd = _open_dir_nofollow("objects", dir_fd=git_fd)
            try:
                info_fd = _open_dir_nofollow("info", dir_fd=objects_fd)
            finally:
                os.close(objects_fd)
        except OSError:
            return False
        try:
            return _prune_alternates_in(info_fd, git_dir / "objects", repo_dir)
        finally:
            os.close(info_fd)
    finally:
        os.close(git_fd)


def _prune_alternates_in(info_fd: int, objects_dir: Path, repo_dir: Path) -> bool:
    try:
        fd = os.open("alternates", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=info_fd)
    except OSError:
        return False
    with os.fdopen(fd, "rb") as fh:
        mode = os.fstat(fh.fileno()).st_mode
        if not stat.S_ISREG(mode):
            return False
        try:
            lines = fh.read().decode("utf-8").splitlines()
        except UnicodeDecodeError:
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
            tmp = f"alternates.{os.urandom(8).hex()}.tmp"
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
            fd = os.open(tmp, flags, stat.S_IMODE(mode), dir_fd=info_fd)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write("\n".join(kept) + "\n")
            os.replace(tmp, "alternates", src_dir_fd=info_fd, dst_dir_fd=info_fd)
        else:
            os.unlink("alternates", dir_fd=info_fd)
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


def _worktrees_holding_refs(repo_dir: Path, refs: tuple[str, ...]) -> dict[str, list[str]]:
    """Map each ref in ``refs`` to the worktree paths whose ``HEAD`` is on it.

    A worktree that has the soon-to-be-deleted branch checked out keeps a
    stale ``HEAD`` pointer after ``update-ref -d`` succeeds in the shared
    refs store. The next ``git fetch`` then re-reports the same "bad object"
    error because git inspects every worktree's ``HEAD`` for connectivity.
    Removing the offending worktree (or running ``git worktree remove
    --force`` on it) clears that pointer so the fetch can recover.
    """
    if not refs:
        return {}
    proc = _run_git(["worktree", "list", "--porcelain"], cwd=repo_dir, token=None, pool=True)
    if proc.returncode != 0:
        return {}
    refs_set = set(refs)
    by_ref: dict[str, list[str]] = {}
    current: dict[str, str] = {}

    def _flush() -> None:
        branch = current.get("branch")
        path = current.get("worktree")
        if branch in refs_set and path:
            by_ref.setdefault(branch, []).append(path)

    for line in proc.stdout.splitlines():
        if not line.strip():
            _flush()
            current.clear()
            continue
        key, _, val = line.partition(" ")
        if key and val:
            current[key] = val
    _flush()
    return by_ref


# What follows ``<key>__`` in the name of one of robomp's workspaces
# (`SandboxManager.workspace_root`): an issue number, or the release checkout.
_WORKSPACE_SUFFIX = re.compile(r"[0-9]+|release")


def _robomp_checkout(repo_dir: Path, path: str) -> Path | None:
    """Return ``path`` if it is one of robomp's checkouts of the pool ``repo_dir``, else ``None``.

    Robomp checks ``<root>/_pool/<key>`` out at ``<root>/<key>__<number>/repo``
    or ``<root>/<key>__release/repo`` (`SandboxManager.workspace_root`). The
    slots can write the registration that names a checkout, so only a path of
    that shape counts. A repository's name may hold ``__``, so the whole
    suffix must match: ``<root>/octo__widget__x__7/repo`` is the checkout of
    ``octo/widget__x``, not one of pool ``octo__widget``'s.
    """
    checkout = Path(os.path.normpath(path))
    workspace = checkout.parent
    prefix = f"{repo_dir.name}__"
    if checkout.name != "repo" or workspace.parent != repo_dir.parent.parent or not workspace.name.startswith(prefix):
        return None
    return checkout if _WORKSPACE_SUFFIX.fullmatch(workspace.name.removeprefix(prefix)) else None


def _remove_worktrees(repo_dir: Path, paths: list[str]) -> None:
    """Delete each checkout in ``paths`` and its registration in the pool.

    The pool-git user can neither see nor delete a checkout that its slot
    owns; `git worktree remove` then drops only the registration. So robomp
    deletes its own checkouts itself first (`_robomp_checkout`), as
    `SandboxManager.remove_workspace` does, and git drops the registration of
    a checkout that is gone. No `git worktree prune`: as that user, it drops
    the registration of every checkout a slot owns.
    """
    for path in paths:
        checkout = _robomp_checkout(repo_dir, path)
        if checkout is not None:
            shutil.rmtree(checkout, ignore_errors=True)
        proc = _run_git(["worktree", "remove", "--force", path], cwd=repo_dir, token=None, pool=True)
        if proc.returncode != 0 or os.path.lexists(path):
            log.warning(
                "failed to remove worktree during fetch repair",
                extra={"repo_dir": str(repo_dir), "worktree": path, "stderr": proc.stderr[:500]},
            )
            continue
        log.warning(
            "removed worktree during fetch repair",
            extra={"repo_dir": str(repo_dir), "worktree": path},
        )


def _delete_bad_refs(repo_dir: Path, output: str) -> bool:
    bad_refs = _bad_refs_from_fetch_output(output)
    if not bad_refs:
        return False
    holding = _worktrees_holding_refs(repo_dir, bad_refs)
    changed = False
    for ref in bad_refs:
        worktrees = holding.get(ref) or []
        if worktrees:
            _remove_worktrees(repo_dir, worktrees)
            changed = True
        proc = _run_git(["update-ref", "-d", ref], cwd=repo_dir, token=None, pool=True)
        if proc.returncode == 0:
            changed = True
            log.warning(
                "deleted invalid git ref during fetch repair",
                extra={"repo_dir": str(repo_dir), "git_ref": ref},
            )
            continue
        log.warning(
            "failed to delete invalid git ref during fetch repair",
            extra={"repo_dir": str(repo_dir), "git_ref": ref, "stderr": proc.stderr[:500]},
        )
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


def _explicit_fetch_remote(remote_url: str | None, *, cwd: Path) -> tuple[str | None, dict[str, str] | None]:
    """Return the remote and the env overlay for a fetch into the pool from ``remote_url``.

    ``remote_url`` is the pool's origin named by its URL (the gh-proxy's
    fetches), so it gets the partial-clone settings of ``origin`` on the
    command line. Without them a `--filter` fetch has git record them in the
    config, robomp's own, which the pool-git user cannot write; and a fetch
    without `--filter` fetches every blob. Git takes no remote name that
    starts with ``/``, so a local path is fetched as its ``file://`` URL.
    ``None`` (fetch from ``origin``) gives ``(None, None)``.
    """
    if remote_url is None:
        return None, None
    local = _local_remote_safe_directory(remote_url, cwd=cwd)
    remote = local.as_uri() if local is not None and not remote_url.startswith("file://") else remote_url
    env = _explicit_remote_env(remote_url, cwd=cwd) or {}
    _append_config(env, f"remote.{remote}.promisor", "true")
    _append_config(env, f"remote.{remote}.partialclonefilter", "blob:none")
    return remote, env


def _make_clone_target_for_pool_git(target: Path) -> None:
    """Create ``target`` if it is missing and give it to the pool-git user, who clones into it.

    That user cannot create entries in ``_pool``. Group `omp`, so with
    ``_pool``'s setgid bit the clone is the slots' to share. ``target`` is
    opened without following a link.
    """
    target.mkdir(exist_ok=True)
    fd = _open_dir_nofollow(target)
    try:
        os.fchown(fd, POOL_GIT_UID, _SHARED_OMP_GID)
    finally:
        os.close(fd)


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
    """Fresh `git clone --filter=blob:none` into `target`, plus robomp's own git dir for it.

    The clone runs as the pool-git user (`pool_git_identity`), in a `target`
    robomp gives that user. Robomp's config for the pool (`robomp_git_env`)
    gets `clone_url` as its origin.
    """
    target.parent.mkdir(parents=True, exist_ok=True)
    if pool_git_identity():
        _make_clone_target_for_pool_git(target)
    args = [
        "clone",
        "--filter=blob:none",
        "--no-tags",
        "--branch",
        default_branch,
        clone_url,
        str(target),
    ]
    proc = _run_git(args, cwd=None, token=token, auth_url=auth_url, safe_directory=safe_directory, as_pool_user=True)
    _check(proc, ["git", *args])
    robomp_git_env(target, origin_url=clone_url)


# Robomp's config sets `gc.auto=0` and `maintenance.auto=false`, so a fetch no
# longer starts gc by itself. `_gc_pool` runs it instead, with git's default
# `gc.auto` threshold; `repack.updateServerInfo=false` because that would write
# `info/refs` in robomp's own dir; `gc.worktreePruneExpire=never` because the
# pool-git user cannot see the checkouts the slots own, so gc would drop the
# registration of each one whose index is older than git's default 3 months.
_POOL_GC_CONFIG: tuple[str, ...] = ("gc.auto=6700", "repack.updateServerInfo=false", "gc.worktreePruneExpire=never")


def _gc_pool(repo_dir: Path) -> None:
    """Run `git gc --auto` in the pool, as the pool-git user, where a fetch ran it before.

    gc takes its lock and writes its log through robomp's links to the pool's
    own `gc.pid` and `gc.log`, never in robomp's dir, and continues in the
    background (`gc.autoDetach`). Best-effort: a failure is logged.
    """
    args = [arg for item in _POOL_GC_CONFIG for arg in ("-c", item)]
    proc = _run_git([*args, "gc", "--auto", "--quiet"], cwd=repo_dir, token=None, pool=True)
    if proc.returncode != 0:
        log.warning("pool gc failed", extra={"repo_dir": str(repo_dir), "stderr": proc.stderr[:500]})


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
    fresh `refs/remotes/origin/*`. After a successful fetch it runs the pool's
    gc (`_gc_pool`).
    """
    _prune_missing_alternates(repo_dir)
    last_proc: subprocess.CompletedProcess[str] | None = None
    remote, extra_env = _explicit_fetch_remote(remote_url, cwd=repo_dir)
    args = (
        ["fetch", "--prune", "origin"]
        if remote is None
        else [
            "fetch",
            "--prune",
            "--no-tags",
            "--filter=blob:none",
            remote,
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
            pool=True,
        )
        if proc.returncode == 0:
            _gc_pool(repo_dir)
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
    walked = _check(
        _run_git(listing, cwd=repo_dir, token=None, safe_directory=safe_directory, pool=True), ["git", *listing]
    )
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
        pool=True,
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
    url, extra_env = _explicit_fetch_remote(remote_url, cwd=repo_dir)
    remote = url or "origin"
    args = ["fetch", "--no-tags", remote, _branch_refspec(ref) if url else ref]
    proc = _run_git(
        args,
        cwd=repo_dir,
        token=token,
        auth_url=auth_url,
        extra_env=extra_env,
        safe_directory=safe_directory,
        pool=True,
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
    url, extra_env = _explicit_fetch_remote(remote_url, cwd=repo_dir)
    remote = url or "origin"
    ref = f"refs/pull/{pr_number}/head" if url else f"pull/{pr_number}/head"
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
                pool=True,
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
                    pool=True,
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
            pool=True,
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
    slot_uid: int | None = None,
) -> str:
    """Return the SHA of HEAD or raise GitCommandError.

    With ``slot_uid``, git runs as that slot when slots are in use
    (`_slot_subprocess_kwargs`), as `inspect_dirty_state` does: a checkout's
    common dir is the pool's, whose config the slots can write.
    """
    args = ["rev-parse", "HEAD"]
    proc = _run_git(
        args,
        cwd=repo_dir,
        token=None,
        safe_directory=safe_directory,
        **_slot_subprocess_kwargs(slot_uid),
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

    head = rev_parse_head(repo_dir, safe_directory=git_safe_directory, slot_uid=slot_uid)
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
    head = rev_parse_head(repo_dir, safe_directory=git_safe_directory, slot_uid=slot_uid)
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
    "POOL_GIT_GID",
    "POOL_GIT_UID",
    "DirtyState",
    "GitCommandError",
    "HeadDriftError",
    "PushResult",
    "clone",
    "fetch_pr_head",
    "fetch_prune",
    "fetch_ref",
    "inspect_dirty_state",
    "point_worktree_at_pool",
    "pool_git_identity",
    "push",
    "push_release",
    "redact_credentials",
    "reset_shared_origin_url",
    "rev_parse_head",
    "robomp_git_dir",
    "robomp_git_env",
]
