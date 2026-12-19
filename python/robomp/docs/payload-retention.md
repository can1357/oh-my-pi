# Event payload retention

`robomp` stores every webhook delivery's full JSON payload in the `events`
table. Rows whose state is `skipped`, `done` or `failed` stay replayable:
`POST /replay`, retry-by-delivery-id and `robomp replay` all re-queue them,
and `WorkerPool._dispatch` reads the stored payload to do the work. Because
of that, payloads are **never blanked automatically** — not at startup, not
on a timer.

## What compaction does and does not touch

`robomp compact-payloads` (explicit maintenance only) blanks the payloads of
`skipped` rows older than the cutoff **except rate-limited ones**:

- **Rate-limited skips** (reason `rate limit: ...`) keep their full payload:
  they are the deliveries operators actually replay, and replaying one
  dispatches the original work.
- **Policy skips** (`repo not on allowlist`, `bot/self comment`,
  `draft PR`, `PR not open`, ...) re-skip identically if replayed, so their
  payloads can never produce work and are safe to drop.

Compaction runs in bounded batches (1000 rows per transaction) so a large
backlog cannot hold the write lock for one giant transaction.

## Page reuse vs. disk reclamation

Blanking a payload frees pages **for reuse by future writes**. With SQLite's
default `auto_vacuum=NONE` the database file does **not** shrink on disk.
If returning space to the filesystem is the goal, run in a maintenance
window (server stopped, or while accepting brief write contention):

```sh
sqlite3 /data/robomp.db "VACUUM;"
```

`VACUUM` rebuilds the whole database; size it against a stopped server for
large files.

## What the indexes do and do not cover

The `events(received_at)` and `events(issue_key, received_at)` indexes bound
`list_events()` and per-issue latest-event lookups, and
`latest_issue_event_state_counts()` resolves each issue's newest state with a
single index-ordered aggregate (one row per issue crosses into Python).
`event_state_counts()` still counts over the whole `state` index — it is an
index-only scan returning five numbers, but it is O(total rows), not
O(recent). Exact global counts cannot be made more bounded without
maintaining a separate counter table.
