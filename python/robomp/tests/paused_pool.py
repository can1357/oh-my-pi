"""A worker pool that never dispatches, for the tests that build the app with create_app."""

from __future__ import annotations

from robomp import pr_status
from robomp.config import Settings
from robomp.db import Database
from robomp.github_backend import GitHubBackend
from robomp.proxy_client import ProxyGitTransport
from robomp.sandbox import SandboxManager


class PausedPool:
    def __init__(self, inflight: list[str] | None = None) -> None:
        self.started = False
        self.stopped = False
        self.inflight = list(inflight or [])
        # server.py._build_state reads pool.status_tracker unconditionally, so
        # the paused pool must mirror the real WorkerPool's attribute.
        self.status_tracker = pr_status.StatusTracker()

    async def start(self) -> None:
        self.started = True

    async def stop(self, *, drain_timeout: float = 25.0, kill_timeout: float = 5.0) -> None:
        self.stopped = True

    def wake(self) -> None:
        pass

    async def cancel_event(self, delivery_id: str) -> bool:
        return False

    async def inflight_snapshot(self) -> list[str]:
        return list(self.inflight)


class PausedPoolFactory:
    def __init__(self, inflight: list[str] | None = None) -> None:
        self.pools: list[PausedPool] = []
        self.inflight = list(inflight or [])

    def __call__(
        self,
        settings: Settings,
        db: Database,
        github: GitHubBackend,
        sandbox: SandboxManager,
        git_transport: ProxyGitTransport,
    ) -> PausedPool:
        pool = PausedPool(self.inflight)
        self.pools.append(pool)
        return pool
