from __future__ import annotations

from robomp.db import Database


def test_list_events_reads_the_latest_page_without_scanning_history(db: Database) -> None:
    history_size = 5000
    with db._txn() as conn:
        conn.executemany(
            "INSERT INTO events (delivery_id, event_type, payload_json, received_at, state) "
            "VALUES (?, 'issues', '{}', ?, 'skipped')",
            ((str(i), f"2026-01-01T00:00:00.{i:06d}Z") for i in range(history_size)),
        )
        # Allow ample SQLite instructions for one page, but not a scan of every row.
        conn.set_progress_handler(lambda: 1, history_size)
        try:
            page = db.list_events(limit=25)
        finally:
            conn.set_progress_handler(None, 0)

    assert [event.delivery_id for event in page] == [str(i) for i in reversed(range(history_size - 25, history_size))]
