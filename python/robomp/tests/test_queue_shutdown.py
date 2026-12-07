"""Graceful shutdown drain + kill behavior on WorkerPool.

These tests exercise the drain-then-kill sequence and resume behavior
without spawning an omp subprocess.
"""

from __future__ import annotations

import asyncio
from contextlib import closing, suppress

import pytest

from robomp.config import Settings
from robomp.db import Database, EventRow
from robomp.queue import WorkerPool
from robomp.slot_pool import SlotPool


class _StubGitHub:
    """Sentinel; queue tests don't talk to GitHub."""


class _StubSandbox:
    """Sentinel; queue tests don't touch the workspace pool."""

    natives_cache = None

    def reclaim_workspace_caches(self, *, repo: str, number: int | str) -> bool:
        del repo, number
        return False

    def reclaim_all_caches(self) -> int:
        return 0


class _StubGitTransport:
    """Sentinel; queue tests don't push."""


def _make_pool(settings: Settings, db: Database) -> WorkerPool:
    return WorkerPool(
        settings=settings,
        db=db,
        github=_StubGitHub(),  # type: ignore[arg-type]
        sandbox=_StubSandbox(),  # type: ignore[arg-type]
        git_transport=_StubGitTransport(),  # type: ignore[arg-type]
        slot_pool=SlotPool(),
    )


def _row(delivery: str = "d1") -> EventRow:
    return EventRow(
        delivery_id=delivery,
        event_type="issues",
        repo="octo/widget",
        issue_key="octo/widget#1",
        payload={"action": "opened"},
        received_at="2026-01-01T00:00:00Z",
        state="running",
        attempts=1,
        last_error=None,
    )


@pytest.mark.asyncio
async def test_non_root_fallback_semaphore_caps_dispatch_concurrency(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings.max_concurrency = 1
    monkeypatch.setattr("robomp.queue.os.geteuid", lambda: 501)

    pool = WorkerPool(
        settings=settings,
        db=db,
        github=_StubGitHub(),  # type: ignore[arg-type]
        sandbox=_StubSandbox(),  # type: ignore[arg-type]
        git_transport=_StubGitTransport(),  # type: ignore[arg-type]
    )

    db.record_event(
        delivery_id="d-one",
        event_type="issues",
        repo="octo/widget",
        issue_key="octo/widget#1",
        payload={"action": "opened"},
        state="running",
    )
    db.record_event(
        delivery_id="d-two",
        event_type="issues",
        repo="octo/widget",
        issue_key="octo/widget#2",
        payload={"action": "opened"},
        state="running",
    )

    dispatch_started = asyncio.Event()
    release_dispatch = asyncio.Event()
    started: list[str] = []

    async def blocked_dispatch(self: WorkerPool, row: EventRow, *, slot_uid: int | None = None) -> None:
        assert slot_uid is None
        started.append(row.delivery_id)
        dispatch_started.set()
        await release_dispatch.wait()

    monkeypatch.setattr(WorkerPool, "_dispatch", blocked_dispatch)

    first = asyncio.create_task(pool._run_event(_row("d-one")))  # noqa: SLF001
    await asyncio.wait_for(dispatch_started.wait(), timeout=1.0)

    second = asyncio.create_task(pool._run_event(_row("d-two")))  # noqa: SLF001
    await asyncio.sleep(0)
    assert started == ["d-one"]

    release_dispatch.set()
    await asyncio.wait_for(asyncio.gather(first, second), timeout=1.0)
    assert started == ["d-one", "d-two"]


@pytest.mark.asyncio
async def test_stop_drains_inflight_within_timeout(settings: Settings, db: Database) -> None:
    """A short in-flight task finishes during the drain window; no kill hook needed."""
    pool = _make_pool(settings, db)

    async def short_coro() -> None:
        await asyncio.sleep(0.05)

    task = asyncio.create_task(short_coro())
    pool._inflight_tasks[task] = "d-short"  # noqa: SLF001

    await pool.stop(drain_timeout=1.0, kill_timeout=0.1)

    assert pool._shutting_down is True  # noqa: SLF001
    assert task.done()


@pytest.mark.asyncio
@pytest.mark.parametrize("use_hook", [True, False])
async def test_stop_preserves_immediate_resume_after_crash_budget_is_exhausted(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch, use_hook: bool
) -> None:
    settings.event_max_retries = 0
    pool = _make_pool(settings, db)
    db.record_event(
        delivery_id="d-shutdown",
        event_type="issues",
        repo="octo/widget",
        issue_key="octo/widget#1",
        payload={"action": "opened"},
    )
    assert db.claim_next_event() is not None
    assert db.reset_stuck_running(max_retries=0, retry_delay_seconds=settings.retry_delay_seconds) == 1
    assert db.requeue_event("d-shutdown", from_states=("failed",))
    row = db.claim_next_event()
    assert row is not None

    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    interrupted = asyncio.Event()

    async def blocked_dispatch(self: WorkerPool, row: EventRow, *, slot_uid: int | None = None) -> None:
        if use_hook:
            self._arm_cancel(row.delivery_id, lambda: loop.call_soon_threadsafe(interrupted.set))  # noqa: SLF001
        started.set()
        await interrupted.wait()
        raise RuntimeError("omp died")

    monkeypatch.setattr(WorkerPool, "_dispatch", blocked_dispatch)
    task = asyncio.create_task(pool._run_event(row))  # noqa: SLF001
    pool._inflight_tasks[task] = row.delivery_id  # noqa: SLF001
    try:
        await asyncio.wait_for(started.wait(), timeout=1.0)
        await pool.stop(drain_timeout=0, kill_timeout=1.0)

        assert task.done()
        assert task.cancelled() == (not use_hook)
        assert interrupted.is_set() is use_hook
        stored = db.get_event(row.delivery_id)
        assert stored is not None and stored.state == "running"
        assert stored.last_error == row.last_error  # shutdown is not a new failure

        with closing(Database(db.path)) as restarted:
            assert (
                restarted.reset_stuck_running(
                    max_retries=settings.event_max_retries, retry_delay_seconds=settings.retry_delay_seconds
                )
                == 1
            )
            resumed = restarted.claim_next_event()
            assert resumed is not None and resumed.delivery_id == row.delivery_id
            # An abrupt exit after the graceful resume is counted again.
            restarted.reset_stuck_running(
                max_retries=settings.event_max_retries, retry_delay_seconds=settings.retry_delay_seconds
            )
            failed = restarted.get_event(row.delivery_id)
            assert failed is not None and failed.state == "failed"
            assert "crash 2" in (failed.last_error or "")
    finally:
        if not task.done():
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task


@pytest.mark.asyncio
async def test_stop_preserves_a_claim_in_progress(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    pool = _make_pool(settings, db)
    db.record_event(delivery_id="d-claim", event_type="issues", repo=None, issue_key=None, payload={})
    claimed = asyncio.Event()
    claim_next = WorkerPool._claim_next_unique  # noqa: SLF001

    async def finish_claim_during_shutdown(self: WorkerPool) -> EventRow | None:
        row = await claim_next(self)
        claimed.set()
        await self._stop.wait()  # noqa: SLF001
        return row

    monkeypatch.setattr(WorkerPool, "_claim_next_unique", finish_claim_during_shutdown)
    await pool.start()
    try:
        await asyncio.wait_for(claimed.wait(), timeout=1.0)
    finally:
        await asyncio.wait_for(pool.stop(drain_timeout=0), timeout=1.0)

    db.reset_stuck_running(max_retries=0, retry_delay_seconds=settings.retry_delay_seconds)
    resumed = db.claim_next_event()
    assert resumed is not None and resumed.delivery_id == "d-claim"


@pytest.mark.asyncio
async def test_run_event_marks_failed_for_unrelated_failure_during_drain(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Only deliberate interruptions are resumed; unrelated drain failures still fail."""
    pool = _make_pool(settings, db)
    settings.event_max_retries = 0

    db.record_event(
        delivery_id="d-real-fail",
        event_type="issues",
        repo="octo/widget",
        issue_key="octo/widget#1",
        payload={"action": "opened"},
        state="running",
    )

    started = asyncio.Event()

    async def fake_dispatch(self: WorkerPool, r: EventRow, *, slot_uid: int | None = None) -> None:
        started.set()
        await self._stop.wait()  # noqa: SLF001
        raise RuntimeError("genuine bug, not shutdown")

    monkeypatch.setattr(WorkerPool, "_dispatch", fake_dispatch)
    task = asyncio.create_task(pool._run_event(_row("d-real-fail")))  # noqa: SLF001
    pool._inflight_tasks[task] = "d-real-fail"  # noqa: SLF001
    try:
        await asyncio.wait_for(started.wait(), timeout=1.0)
    finally:
        await pool.stop(drain_timeout=1.0)

    stored = db.get_event("d-real-fail")
    assert stored is not None
    assert stored.state == "failed", "non-shutdown failure during drain must mark failed"
    assert stored.last_error is not None
    assert "genuine bug, not shutdown" in stored.last_error
