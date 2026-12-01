"""No-follow filesystem primitives for the root-run work on paths a slot can change.

robomp runs as root on the pool clones and the workspaces that slot users
share. With slot isolation on, a slot can write the pool's git metadata and
its own workspace: a link left, or swapped in, below robomp's root would take
a root-run read, rename, write or delete into whatever the link names. These
helpers open directories from robomp's resolved root one part at a time
without following a link, read admin files without following a link or
blocking on a FIFO, and list and delete a pool's `worktrees/<id>`
registrations through those directories without running git.

Used by `robomp.git_ops` (the fetch repair) and `robomp.sandbox` (workspace
add, resume, removal and cache reclaim).
"""

from __future__ import annotations

import errno
import logging
import os
import shutil
import stat
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger(__name__)


class RegistrationDropError(RuntimeError):
    """A `worktrees/<id>` registration robomp set out to drop could not be deleted; the message names each one and why."""


def find_git_dir(repo_dir: Path) -> Path | None:
    """The git directory of the repository or worktree at ``repo_dir``, or None when there is none."""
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
        found = Path(text[len(prefix) :].strip())
        return found if found.is_absolute() else (repo_dir / found).resolve()
    if (repo_dir / "HEAD").exists() and (repo_dir / "objects").is_dir():
        return repo_dir
    return None


def open_child_dir(parent: int, name: str) -> int:
    """Open directory ``name`` in directory fd ``parent``, refusing a link.

    ``name`` is checked with `lstat`, opened, and must be the directory
    checked (`shutil.rmtree`'s own guard). A link is refused with `ELOOP`
    right after `lstat` rather than relying on `open`: on Linux
    `open(<link>, O_DIRECTORY|O_NOFOLLOW)` fails with `ENOTDIR` (which
    callers like `git_ops._open_dir_if_there` read as absence), while gVisor
    opens the link's target. A non-directory swapped in between `lstat` and
    `open` is refused with `ELOOP` as well. The caller closes the returned fd.
    """
    checked = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if stat.S_ISLNK(checked.st_mode):
        raise OSError(errno.ELOOP, os.strerror(errno.ELOOP), name)
    if not stat.S_ISDIR(checked.st_mode):
        raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), name)
    try:
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    except NotADirectoryError:
        raise OSError(errno.ELOOP, os.strerror(errno.ELOOP), name) from None
    if not os.path.samestat(checked, os.fstat(fd)):
        os.close(fd)
        raise OSError(errno.ELOOP, os.strerror(errno.ELOOP), name)
    return fd


def open_dir_without_links(top: Path, path: Path) -> int:
    """Open ``path``, a directory at or under the trusted root ``top``, refusing a link at any part below ``top``.

    robomp runs as root on paths a slot can change: a link left, or swapped
    in, at one of those parts would take a root-run rename, write or delete
    into whatever the link names. ``top`` is robomp's own directory, resolved
    by the caller with `os.path.realpath`, and is opened by its path, so the
    directories above it need search permission only. Each part of ``path``
    below it is opened from the one above it (`open_child_dir`). ``path``
    must be ``top`` or a path under it, as text, with no `..` part: anything
    else raises ValueError. The caller closes the returned fd.
    """
    parts = path.relative_to(top).parts
    if ".." in parts:
        raise ValueError(f"{path} has a '..' part")
    fd = os.open(top, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in parts:
            child = open_child_dir(fd, part)
            os.close(fd)
            fd = child
    except OSError:
        os.close(fd)
        raise
    return fd


def real_path(path: str | Path) -> str:
    """``path`` made absolute, its parents resolved as the kernel walks them, its last part kept as is.

    `os.path.abspath` would drop `<link>/..` as text before resolving the
    link; the kernel and git resolve `<link>` first and go up from its target.
    """
    head, tail = os.path.split(os.path.join(os.getcwd(), path))
    return os.path.join(os.path.realpath(head), tail)


# `gitdir` holds one path and `HEAD` one ref: read at most this much of either.
_ADMIN_FILE_MAX_BYTES = 65536


def read_admin_file(entry: int, name: str) -> bytes | None:
    """The bytes of the regular file ``name`` in directory fd ``entry``, or None.

    ``name`` is opened without following a link and with `O_NONBLOCK`, so a
    FIFO there cannot block the open, and it must be a regular file once
    open, so nothing reads from a FIFO or a device. A link, a FIFO, any other
    file that is not a regular one, or one that cannot be opened reads as
    None.
    """
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=entry)
    except OSError:
        return None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        return os.read(fd, _ADMIN_FILE_MAX_BYTES)
    except OSError:
        return None
    finally:
        os.close(fd)


@dataclass(frozen=True)
class Registration:
    """A `worktrees/<id>` entry as `registered_worktrees` read it."""

    entry: str
    """The entry's path."""
    worktree: str
    """The resolved path of the worktree its `gitdir` registers."""
    head: str | None
    """The ref its `HEAD` is on; None when detached or unreadable."""
    locked: bool
    """A `locked` file is there, or its absence cannot be confirmed."""


def _from_admin_dir(entry: str, relative: str) -> str:
    """``relative``, a `gitdir` path relative to the registration directory ``entry`` (git 2.48's `worktree.useRelativePaths`), made absolute.

    Git resolves it from `worktrees/<id>/`. Its leading `..` parts go up from
    ``entry`` as text: ``entry`` and each directory above it was opened
    without following a link, or is above robomp's resolved root, so the
    kernel goes up the same way, and a link a slot swaps in at ``entry``
    afterwards is not followed. The caller resolves the rest as it resolves
    an absolute `gitdir` (`real_path`).
    """
    base = entry
    parts = relative.split("/")
    while parts and parts[0] in ("", ".", ".."):
        if parts.pop(0) == "..":
            base = os.path.dirname(base)
    return os.path.join(base, *parts)


def registered_worktrees(pool: Path) -> list[Registration]:
    """Each `worktrees/<id>` entry of ``pool``, with the worktree it registers, its `HEAD` ref and its lock.

    Each entry's `gitdir` (`<worktree>/.git`, as git writes it) is read as
    bytes and its worktree resolved as git and the kernel resolve it; a
    relative one (git 2.48's `worktree.useRelativePaths`) from the entry's
    directory, as git does (`_from_admin_dir`). No listing is parsed and git
    does not run, so one unreadable, locked or oddly named entry cannot stop
    the others. The pool directory is resolved first, and `worktrees` is
    listed through a directory opened from it without following a link below
    it. With slot isolation on, a slot can write the git directory: a
    `worktrees` that is a link lists nothing, as it could name another pool's
    registrations, and neither does a git directory outside the pool. A
    `worktrees` that cannot be opened or listed for any other reason lists
    nothing too, with a warning, as `git worktree list` failing did.

    A slot can write every entry too, so each one is opened from that pinned
    `worktrees` directory without following a link, and its `gitdir` and
    `HEAD` are read through it with `read_admin_file`: a link there is not
    followed to a file of the slot's choosing, and a FIFO there cannot block
    root. An entry that is a link, or whose `gitdir` cannot be read that way
    or does not end in `/.git`, is left out: robomp cannot tell which
    worktree it registers, so nothing that works from this list deletes it.
    A `HEAD` that cannot be read that way is on no ref, so the fetch repair
    never takes the entry for one that holds the bad ref. `locked` is checked
    with `lstat` through the entry's directory, and anything but its
    confirmed absence counts as locked.
    """
    root = Path(os.path.realpath(pool))
    found = find_git_dir(root)
    if found is None:
        return []
    worktrees = found / "worktrees"
    try:
        fd = open_dir_without_links(root, worktrees)
    except (FileNotFoundError, NotADirectoryError):
        return []
    except ValueError:
        log.warning("left the worktree registrations outside the pool", extra={"worktrees": str(worktrees)})
        return []
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            log.warning("left the worktree registrations behind a link", extra={"worktrees": str(worktrees)})
        else:
            log.warning(
                "could not list the worktree registrations", extra={"worktrees": str(worktrees), "error": str(exc)}
            )
        return []
    registered: list[Registration] = []
    try:
        try:
            names = [entry.name for entry in os.scandir(fd) if entry.is_dir(follow_symlinks=False)]
        except OSError as exc:
            log.warning(
                "could not list the worktree registrations", extra={"worktrees": str(worktrees), "error": str(exc)}
            )
            return []
        for name in names:
            try:
                entry_fd = open_child_dir(fd, name)
            except OSError:
                continue
            try:
                back = read_admin_file(entry_fd, "gitdir")
                head = read_admin_file(entry_fd, "HEAD")
                try:
                    os.stat("locked", dir_fd=entry_fd, follow_symlinks=False)
                except FileNotFoundError:
                    locked = False
                except OSError:
                    locked = True
                else:
                    locked = True
            finally:
                os.close(entry_fd)
            if back is None:
                continue
            path = os.fsdecode(back.rstrip(b"\r\n"))
            if not path.endswith("/.git"):
                continue
            entry = os.path.join(worktrees, name)
            worktree = path.removesuffix("/.git")
            if not os.path.isabs(worktree):
                worktree = _from_admin_dir(entry, worktree)
            ref = os.fsdecode(head).strip() if head is not None else ""
            registered.append(
                Registration(
                    entry=entry,
                    worktree=real_path(worktree),
                    head=ref.removeprefix("ref: ") if ref.startswith("ref: ") else None,
                    locked=locked,
                )
            )
    finally:
        os.close(fd)
    return registered


def _dead_registrations(pool: Path, matches: Callable[[str], bool]) -> list[str]:
    """The `worktrees/<id>` entries of ``pool`` whose worktree is gone and whose resolved path ``matches``."""
    return [
        registration.entry
        for registration in registered_worktrees(pool)
        if not os.path.lexists(registration.worktree) and matches(registration.worktree)
    ]


def drop_worktree_registration(checkout: Path, pool: Path, *, under: bool = False) -> None:
    """Delete ``pool``'s registrations of ``checkout`` once it is gone; with ``under``, of everything below it too.

    A failed remove or add leaves a registration behind, and it keeps holding
    its branch: the next add at that path, or of that branch, fails. Every dead
    entry whose worktree resolves to ``checkout`` is deleted, locked or not (a
    `git` wrapper on PATH may lock every `git worktree add`), and every live
    one, and every other dead one, is left alone. Nothing is deleted while
    anything is left at a registered path, and git never runs: it would follow
    a link left there into another worktree. Each entry is deleted through
    its parent, opened from the resolved pool without following a link below
    it (`delete_registration`).
    Raises RegistrationDropError when an entry cannot be deleted; the others
    are deleted first.
    """
    target = real_path(checkout)
    if not under and os.path.lexists(target):
        return
    prefix = target + os.sep
    failed: list[str] = []
    for admin in _dead_registrations(pool, lambda wt: wt == target or (under and wt.startswith(prefix))):
        try:
            delete_registration(pool, admin)
        except (OSError, ValueError) as exc:
            failed.append(f"{admin}: {exc}")
    if failed:
        raise RegistrationDropError(f"could not drop the registration of {checkout}: " + "; ".join(failed))


def delete_registration(pool: Path, entry: str) -> None:
    """Delete ``pool``'s `worktrees/<id>` entry ``entry`` through its parent, opened from the resolved pool.

    With slot isolation on, a slot can write the pool's git directory, so
    `shutil.rmtree` by path would follow a link swapped in for `worktrees`
    into whatever it names: no link below the pool directory is followed. An
    entry outside the pool raises ValueError.
    """
    head, name = os.path.split(entry)
    fd = open_dir_without_links(Path(os.path.realpath(pool)), Path(head))
    try:
        shutil.rmtree(name, dir_fd=fd)
    finally:
        os.close(fd)
