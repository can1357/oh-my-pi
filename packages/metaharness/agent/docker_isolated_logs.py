"""Harbor Docker environment whose `/logs/verifier` lives in the container.

Docker hosts that share host files through a VM (OrbStack, Docker Desktop,
Colima) do not enforce Unix permissions on bind mounts for unprivileged
container users: after a verifier's `chown root:root; chmod 0700 /logs/verifier`,
an unprivileged process can still write `/logs/verifier/reward.txt`. Tasks that
test this hardening fail on such hosts no matter what the agent submits.

This environment keeps every Harbor mount except the verifier log dir. The
verifier dir is created inside the container (mode 0777, as Harbor does for
mount targets), so in-container permissions apply exactly as on a Linux host,
and the environment reports `mounted=False` so Harbor downloads the verifier
dir after grading — in the agent environment and in separate verifier
environments alike. `/logs/agent` and `/logs/artifacts` stay bind-mounted so
the host keeps tailing `agent/omp.txt` live; the transfers Harbor issues for
non-mounted environments are elided for paths whose host side is that same
bind-mount source (copying a bind-mounted file onto itself truncates it).

Selected via `harbor run --environment-import-path docker_isolated_logs:DockerIsolatedLogsEnvironment`
with the directory of this file on `PYTHONPATH`.
"""

from __future__ import annotations

import tempfile
from collections.abc import Sequence
from pathlib import Path, PurePosixPath
from typing import override

from harbor.environments.capabilities import EnvironmentCapabilities
from harbor.environments.docker import write_mounts_compose_file
from harbor.environments.docker.docker import DockerEnvironment
from harbor.models.trial.paths import EnvironmentPaths


def bound_host_path(mounts: Sequence[dict], container_path: str) -> Path | None:
    """Host path behind `container_path` when it lies inside a bind mount."""
    path = PurePosixPath(container_path)
    for mount in mounts:
        target = mount.get("target")
        if mount.get("type") != "bind" or not target:
            continue
        root = PurePosixPath(target)
        if path == root or root in path.parents:
            return Path(mount["source"]).joinpath(*path.relative_to(root).parts)
    return None


def is_self_transfer(
    mounts: Sequence[dict], container_path: str, host_path: Path | str
) -> bool:
    """Whether copying between the two paths would copy a bind-mounted file onto itself."""
    bound = bound_host_path(mounts, container_path)
    return bound is not None and bound.resolve() == Path(host_path).resolve()


class DockerIsolatedLogsEnvironment(DockerEnvironment):
    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        verifier_dir = str(EnvironmentPaths.for_os(self.os).verifier_dir)
        # `_mounts` still lists the verifier dir so `start()` creates and
        # chmods it in the container; only the compose override drops it.
        self._bind_mounts = [
            mount for mount in self._mounts if mount.get("target") != verifier_dir
        ]

    @property
    @override
    def capabilities(self) -> EnvironmentCapabilities:
        return super().capabilities.model_copy(update={"mounted": False})

    @override
    def _write_mounts_compose_file(self) -> Path:
        self._cleanup_mounts_compose_file()
        self._mounts_compose_temp_dir = tempfile.TemporaryDirectory()
        path = Path(self._mounts_compose_temp_dir.name) / "docker-compose-mounts.json"
        return write_mounts_compose_file(path, self._bind_mounts)

    async def _chown_bound(self, container_path: str) -> None:
        # What Harbor's mounted path does before the host reads the logs.
        try:
            await self._chown_to_host_user(container_path, recursive=True)
        except Exception as e:
            self.logger.warning(f"Failed to chown {container_path}: {e}")

    @override
    async def upload_file(self, source_path: Path | str, target_path: str):
        if not is_self_transfer(self._bind_mounts, target_path, source_path):
            await super().upload_file(source_path, target_path)

    @override
    async def upload_dir(self, source_dir: Path | str, target_dir: str):
        if not is_self_transfer(self._bind_mounts, target_dir, source_dir):
            await super().upload_dir(source_dir, target_dir)

    @override
    async def download_file(self, source_path: str, target_path: Path | str):
        if is_self_transfer(self._bind_mounts, source_path, target_path):
            await self._chown_bound(source_path)
            return
        await super().download_file(source_path, target_path)

    @override
    async def download_dir(self, source_dir: str, target_dir: Path | str):
        if is_self_transfer(self._bind_mounts, source_dir, target_dir):
            await self._chown_bound(source_dir)
            return
        await super().download_dir(source_dir, target_dir)

    @override
    async def download_dir_filtered(
        self,
        *,
        source_dir: str,
        target_dir: Path | str,
        include: Sequence[str] | None = None,
        exclude: Sequence[str] | None = None,
        protect: Sequence[str] | None = None,
    ) -> None:
        # Mounted environments ignore include/exclude filters too.
        if is_self_transfer(self._bind_mounts, source_dir, target_dir):
            await self._chown_bound(source_dir)
            return
        await super().download_dir_filtered(
            source_dir=source_dir,
            target_dir=target_dir,
            include=include,
            exclude=exclude,
            protect=protect,
        )
