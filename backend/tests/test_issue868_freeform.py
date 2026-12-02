"""Proving test for issue #868 — every page an executor applies keeps the run row alive.

The stale-run reaper fails every ``running`` row older than its cutoff, and before this change
only the claim touched ``updated_at``: a run that fetched and applied more than one page could
age past the cutoff mid-flight and be reaped while its executor was still alive. Every page an
executor applies now touches ``updated_at`` as well, so the cutoff bounds the time between two
pages, not the length of a run.

Proven against the test database:

* ``app.ingest.service._PAGE_SIZE`` is 4 and the fake ``_fetch_page`` serves two pages of
  Orders rows — OrderIDs 1-4, then 5 and 6;
* on its first call the fake moves the pipeline's running run's ``updated_at`` back two hours,
  as if the run had been claimed long ago;
* on its second call the worker's real ``reap_stale_running()`` runs with its default cutoff
  and its count is recorded;
* ``start_run(pipeline_id)`` makes exactly two fetches, the recorded count is 0, and the run
  answers ``succeeded`` with 6 inserts.

On main the reaper fails the run (count 1) and ``start_run`` does not answer ``succeeded``.
"""

import json
from datetime import datetime, timedelta, timezone

from app.db.connection import get_cursor
from app.ingest.service import start_run
from app.worker.loop import reap_stale_running
from tests.test_worker import _ROWS_JSON, _discovered_pipeline, _drain_queue


def _orders_page(order_ids):
    """The worker tests' Orders rows, for the given OrderIDs."""
    return json.dumps(
        {
            "value": [
                {
                    "OrderID": i,
                    "OrderDate": f"1998-05-{i + 1:02d}T00:00:00Z",
                    "Freight": 10.0 + i,
                    "ShipCountry": ["USA", "UK", "France"][i % 3],
                    "CustomerID": 100 + i,
                }
                for i in order_ids
            ]
        }
    ).encode()


def test_issue868_freeform(client, admin_headers, monkeypatch):
    pid, _did = _discovered_pipeline(client, admin_headers, monkeypatch)
    _drain_queue()
    monkeypatch.setattr("app.ingest.service._PAGE_SIZE", 4)
    monkeypatch.setattr("app.profiling.service._fetch_rows", lambda url: _ROWS_JSON)

    fetches = 0
    reaped = {}

    def fake_fetch_page(url, timeout=30):
        nonlocal fetches
        fetches += 1
        with get_cursor() as cur:
            cur.execute(
                "SELECT id FROM runs WHERE pipeline_id = %s AND status = 'running'",
                (pid,),
            )
            rows = cur.fetchall()
        assert len(rows) == 1  # only this test's run is running
        run_id = rows[0]["id"]
        if fetches == 1:
            stale = datetime.now(timezone.utc) - timedelta(hours=2)
            with get_cursor() as cur:
                cur.execute(
                    "UPDATE runs SET updated_at = %s "
                    "WHERE id = %s AND status = 'running'",
                    (stale, run_id),
                )
            return _orders_page(range(1, 5))
        reaped["count"] = (
            reap_stale_running()
        )  # the worker's real reaper, default cutoff
        return _orders_page(range(5, 7))

    monkeypatch.setattr("app.ingest.service._fetch_page", fake_fetch_page)

    body = start_run(pid)
    assert fetches == 2
    assert reaped["count"] == 0  # the per-page heartbeat kept the run inside the cutoff
    assert body["status"] == "succeeded"
    assert body["inserts"] == 6
