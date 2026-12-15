"""Local issue/PR search index: webhook ingest, periodic reconcile, query parsing.

The `issue_index` table mirrors every issue and PR of the allowlisted repos so
`gh_search_issues` answers from SQLite FTS5 instead of the GitHub search API.
Freshness comes from two directions:

  - `ingest_webhook_payload` upserts on every `issues` / `issue_comment` /
    `pull_request*` delivery, keeping the hot path current in real time.
  - `IssueIndexSync` reconciles each repo every `issue_index_sync_seconds`
    (and backfills on first run) via `/repos/{repo}/issues?since=…`, catching
    anything webhooks missed while the orchestrator was down.

`parse_search_query` translates the GitHub-search-flavored tool query into the
structured filters `Database.search_issue_index` takes, so the agent keeps one
query language whether the lookup is served locally or remotely.
`duplicate_candidates` runs the same index against a new issue's own text so
the triage kickoff lists likely originals before the agent searches at all.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Mapping
from datetime import UTC, datetime, timedelta

from robomp.config import Settings
from robomp.db import Database
from robomp.github_backend import GitHubBackend
from robomp.github_client import (
    GitHubError,
    IssueIndexEntry,
    IssueInfo,
    index_entry_from_issue_object,
    index_entry_from_pr_object,
)
from robomp.platform_utils import backend_for_repo
from robomp.search_query import ParsedSearchQuery, parse_search_query

log = logging.getLogger(__name__)

# Overlap subtracted from the watermark on every reconcile so a sync that
# raced a concurrent update can never permanently skip it.
_SYNC_OVERLAP = timedelta(minutes=2)
_MAX_PAGES_PER_TICK = 30
# Duplicate-candidate query: distinct words of the title plus the start of the
# body. On oh-my-pi's backlog, 32 terms put the known original in the top 8 for
# 53 of 60 duplicates; longer queries only added noise.
_CANDIDATE_TERM_RE = re.compile(r"\w{3,}")
_CANDIDATE_BODY_CHARS = 2000
_CANDIDATE_MAX_TERMS = 32


def entry_state(entry: IssueIndexEntry) -> str:
    """Display state of an index row: `merged`, `closed (duplicate)`, `open`, …"""
    if entry.is_pull_request and entry.merged_at:
        return "merged"
    if entry.state_reason:
        return f"{entry.state} ({entry.state_reason})"
    return entry.state


def duplicate_candidates(db: Database, issue: IssueInfo, *, limit: int = 8) -> list[IssueIndexEntry] | None:
    """Indexed issues/PRs whose text best matches `issue`, best first, excluding `issue` itself.

    Returns `None` before the repo's first index backfill, when an empty list
    would falsely claim there are no matches.
    """
    if db.issue_index_watermark(issue.repo) is None:
        return None
    text = f"{issue.title}\n{issue.body[:_CANDIDATE_BODY_CHARS]}".lower()
    terms = tuple(dict.fromkeys(_CANDIDATE_TERM_RE.findall(text)))[:_CANDIDATE_MAX_TERMS]
    if not terms:
        return []
    entries = db.search_issue_index(issue.repo, keywords=terms, limit=limit + 1)
    return [e for e in entries if e.number != issue.number][:limit]


def ingest_webhook_payload(db: Database, repo: str, event_type: str, payload: Mapping[str, object]) -> bool:
    """Upsert the issue/PR carried by a webhook delivery into the index.

    Returns True when the payload contained an indexable object. Runs before
    routing so even deliveries the router skips (bot comments, unhandled
    actions) still refresh the index.
    """
    if event_type in ("issues", "issue_comment"):
        obj = payload.get("issue")
        if isinstance(obj, Mapping) and obj.get("number") is not None:
            db.upsert_issue_index(index_entry_from_issue_object(repo, obj))
            return True
        return False
    if event_type.startswith("pull_request"):
        obj = payload.get("pull_request")
        if isinstance(obj, Mapping) and obj.get("number") is not None:
            db.upsert_issue_index(index_entry_from_pr_object(repo, obj))
            return True
        return False
    return False


def _utcnow_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _overlapped(watermark: str) -> str:
    """Rewind an ISO watermark by the sync overlap; fall back to the raw value."""
    try:
        parsed = datetime.strptime(watermark, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
    except ValueError:
        return watermark
    return (parsed - _SYNC_OVERLAP).strftime("%Y-%m-%dT%H:%M:%SZ")


class IssueIndexSync:
    """Background reconciler for the local issue index.

    First tick per repo backfills everything (`since=None`); later ticks pull
    only issues updated after the stored watermark (minus a small overlap).
    Pagination is bounded per tick — a huge backlog finishes across ticks
    rather than hogging one.
    """

    def __init__(
        self, *, settings: Settings, db: Database, github: GitHubBackend, forgejo_github: GitHubBackend | None = None
    ) -> None:
        self._settings = settings
        self._db = db
        self._github = github
        self._forgejo_github = forgejo_github
        self._task: asyncio.Task[None] | None = None
        self._stop_event: asyncio.Event | None = None
        # Keep the query window fixed while resuming created-desc pages.
        # A process restart safely repeats the sweep: its watermark is not
        # advanced until every page has been ingested.
        self._forgejo_sweeps: dict[str, tuple[str | None, int, str]] = {}

    @property
    def enabled(self) -> bool:
        return self._settings.issue_index_sync_seconds > 0

    async def start(self) -> None:
        """Spawn the background loop. No-op when disabled."""
        if not self.enabled:
            log.info("issue index sync disabled")
            return
        if self._task is not None:
            return
        self._stop_event = asyncio.Event()
        self._task = asyncio.create_task(self._run(), name="issue-index-sync")
        log.info(
            "issue index sync started",
            extra={"interval_seconds": self._settings.issue_index_sync_seconds},
        )

    async def stop(self) -> None:
        """Signal the loop to exit and await its termination."""
        if self._task is None:
            return
        assert self._stop_event is not None
        self._stop_event.set()
        try:
            await asyncio.wait_for(self._task, timeout=5.0)
        except TimeoutError:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass
        finally:
            self._task = None
            self._stop_event = None

    async def _run(self) -> None:
        assert self._stop_event is not None
        interval = float(self._settings.issue_index_sync_seconds)
        while not self._stop_event.is_set():
            try:
                await self.tick()
            except Exception:
                log.exception("issue index sync tick failed")
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=interval)
            except TimeoutError:
                continue

    async def tick(self) -> None:
        """Reconcile every allowlisted repo once."""
        for repo in self._settings.repo_allowlist:
            try:
                await self.sync_repo(repo)
            except GitHubError as exc:
                log.warning(
                    "issue index sync failed; will retry next tick",
                    extra={"repo": repo, "status": exc.status, "gh_message": exc.message},
                )

    async def sync_repo(self, repo: str) -> int:
        """Pull updated issues/PRs for one repo into the index. Returns count ingested."""
        gh = backend_for_repo(self._settings, repo, self._github, self._forgejo_github)
        started_at = _utcnow_iso()
        watermark = self._db.issue_index_watermark(repo)
        since = _overlapped(watermark) if watermark else None
        ingested = 0
        exhausted = False
        last_seen = ""
        is_forgejo = gh.platform == "forgejo"
        first_page = 1
        if is_forgejo and repo in self._forgejo_sweeps:
            since, first_page, started_at = self._forgejo_sweeps[repo]
        page_size = gh.max_page_size
        for page in range(first_page, first_page + _MAX_PAGES_PER_TICK):
            batch = await gh.list_issue_index_entries(repo, since=since, page=page, per_page=page_size)
            for entry in batch:
                self._db.upsert_issue_index(entry)
                if entry.updated_at > last_seen:
                    last_seen = entry.updated_at
            ingested += len(batch)
            if len(batch) < page_size:
                exhausted = True
                break
        if exhausted:
            # Everything up to tick start is ingested; later updates are the
            # next tick's problem (or a webhook's).
            self._db.set_issue_index_watermark(repo, started_at)
            self._forgejo_sweeps.pop(repo, None)
        elif is_forgejo:
            # ListIssues is created-desc, not updated-at ordered. A since
            # watermark cannot represent a partial page traversal. Resume
            # the same window next tick and commit its start only at EOF.
            self._forgejo_sweeps[repo] = (since, page + 1, started_at)
        elif last_seen:
            # Page budget hit mid-backfill (GitHub ascending pages): advance
            # the watermark only to the newest updated_at actually ingested,
            # so the next tick resumes there.
            self._db.set_issue_index_watermark(repo, last_seen)
        log.info(
            "issue index synced",
            extra={"repo": repo, "ingested": ingested, "backfill": watermark is None, "complete": exhausted},
        )
        return ingested


__all__ = [
    "IssueIndexSync",
    "ParsedSearchQuery",
    "duplicate_candidates",
    "entry_state",
    "ingest_webhook_payload",
    "parse_search_query",
]
