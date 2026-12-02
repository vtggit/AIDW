"""Proving test for issue #866 — the in-API executor claims its own run at insert time.

``start_run`` used to insert a ``pending`` row and claim it a moment later; a worker polling
in that gap could claim the row itself, and ``start_run`` then answered with the row merely
claimed — ``running`` — without executing it. The executor now inserts the row already
``running`` (``create_pending_run(..., claimed=True)``, ``started_at`` equal to
``created_at``) and executes it with ``claimed=True``.

Proven against the test database:

* wrapping the real ``app.ingest.service.create_pending_run`` so that, right after the real
  function returns, the worker's real ``claim_next()`` runs once and its answer is recorded:
  the recorded claim is ``None`` — the worker found nothing pending;
* ``start_run(pipeline_id)`` answers status ``succeeded``;
* the run's row reads ``succeeded``, with ``started_at`` set (equal to ``created_at``).
"""

from app.ingest.service import create_pending_run, start_run
from app.repositories.runs_postgres_repository import RunPostgresRepository
from app.worker.loop import claim_next
from tests.test_worker import _ROWS_JSON, _discovered_pipeline, _drain_queue


def test_issue866_freeform(client, admin_headers, monkeypatch):
    pid, _did = _discovered_pipeline(client, admin_headers, monkeypatch)
    _drain_queue()
    monkeypatch.setattr("app.ingest.service._fetch_page", lambda url: _ROWS_JSON)
    monkeypatch.setattr("app.profiling.service._fetch_rows", lambda url: _ROWS_JSON)

    recorded = {}

    def create_and_probe(*args, **kwargs):
        row = create_pending_run(*args, **kwargs)
        recorded["claim"] = (
            claim_next()
        )  # the worker's real claim, right after the insert
        return row

    monkeypatch.setattr("app.ingest.service.create_pending_run", create_and_probe)

    body = start_run(pid)
    assert body["status"] == "succeeded"
    assert recorded["claim"] is None  # the worker found nothing pending to claim

    row = RunPostgresRepository().get_by_id(body["id"])
    assert row["status"] == "succeeded"
    assert row["started_at"] is not None
    assert row["started_at"] == row["created_at"]
