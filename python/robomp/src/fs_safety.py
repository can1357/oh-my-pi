"""Directories that robomp, as root, opens below a trusted root without following a link.

The slots can rename or replace what lies below robomp's workspace root and the
natives cache's, so root reaches a path there through descriptors opened one
component at a time. `robomp.sandbox`, `robomp.host_tools` and
`robomp.natives_cache` share these primitives; this module imports none of them.
"""

from __future__ import annotations

import errno
import os
import stat
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path


def open_directory_at(name: str, *, dir_fd: int) -> int:
    """Open directory ``name`` in ``dir_fd``; raise if it is a symbolic link or not a directory.

    ``O_NOFOLLOW`` goes without ``O_DIRECTORY``: gVisor follows a final
    symbolic link when both flags are set, so the type check runs on the open
    descriptor instead. ``O_NONBLOCK`` keeps a FIFO at ``name`` from blocking.
    """
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    if not stat.S_ISDIR(os.fstat(fd).st_mode):
        os.close(fd)
        raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), name)
    return fd


@contextmanager
def pinned_directory(
    path: Path, *, root: Path, create: bool = False, owner: tuple[int, int] | None = None
) -> Generator[int]:
    """Pin directory ``path``, which is ``root`` or below it, and yield a descriptor for it.

    ``root`` is opened by its path, following links: the caller vouches that
    no slot can change ``root`` or a directory above it. Each component of
    ``path`` below ``root`` is then opened without following a link, so a
    link planted there raises instead of leading elsewhere. With ``create``,
    a missing component is made with mode 0700 and handed to ``owner`` if
    given. Raises ``ValueError`` when ``path`` is not ``root`` or below it.
    """
    rel = Path(os.path.abspath(path)).relative_to(os.path.abspath(root))
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in rel.parts:
            try:
                child = open_directory_at(part, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
                child = open_directory_at(part, dir_fd=fd)
                if owner is not None:
                    os.fchown(child, *owner)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)
