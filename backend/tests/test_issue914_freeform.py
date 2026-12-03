"""Proof for issue #914 — sequence-run execution leaves the API process.

Proves the worker executor mode of POST /api/sequence-runs/{id}/execute:
with INGEST_EXECUTOR=worker the API stamps execute_requested_at on a
pending, unclaimed run and answers 202 with the run (the body GET
/api/sequence-runs/{id} returns) without executing anything; a second
execute keeps the stamp; the worker's claim path
(execute_scheduled_run_once) then picks the run up and completes it with
both steps run; a further execute answers 409 and an unknown run 404.
With INGEST_EXECUTOR=inline the endpoint answers 503 naming both settings
while ENABLE_INAPI_EGRESS is off — nothing stamped, nothing executed — and
executes the run in the API once it is on.
"""

import uuid

from app.db.connection import get_cursor
from app.ingest import service as ingest_service
from app.worker.scheduled_execution import execute_scheduled_run_once
from tests.test_issue644_freeform import _create_fixture


def _run_row(run_id: str) -> dict:
    with get_cursor() as cur:
        cur.execute("SELECT * FROM sequence_runs WHERE id = %s", (run_id,))
        return dict(cur.fetchone())


def _step_statuses(run_id: str) -> list[str]:
    with get_cursor() as cur:
        cur.execute(
            "SELECT status FROM sequence_run_steps "
            "WHERE run_id = %s ORDER BY created_at",
            (run_id,),
        )
        return [row["status"] for row in cur.fetchall()]


def test_issue914_freeform(client, admin_headers, monkeypatch):
    start_run_calls: list[str] = []

    def _fake_start_run(pipeline_id: str) -> dict:
        start_run_calls.append(pipeline_id)
        return {"status": "succeeded"}

    monkeypatch.setattr(ingest_service, "start_run", _fake_start_run)

    # ------------------------------------------------------------------
    # INGEST_EXECUTOR=worker: the API only requests, never executes
    # ------------------------------------------------------------------
    monkeypatch.setattr("app.api.sequence_runs.INGEST_EXECUTOR", "worker")
    pipeline_id, run_id = _create_fixture(client, admin_headers, "worker")

    resp = client.post(f"/api/sequence-runs/{run_id}/execute", headers=admin_headers)
    assert resp.status_code == 202, f"Execute returned {resp.status_code}: {resp.text}"
    body = resp.json()
    assert body["id"] == run_id
    assert body["started_at"] is None

    # 202 carries the run, serialized as GET /api/sequence-runs/{id} returns it
    got = client.get(f"/api/sequence-runs/{run_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert body == got.json()

    # The row is still pending, the request is stamped, nothing executed
    row = _run_row(run_id)
    assert (row["status"] or "pending") == "pending"
    assert row["started_at"] is None
    assert row["execute_requested_at"] is not None
    assert start_run_calls == []
    assert _step_statuses(run_id) == []

    # A second execute answers 202 and keeps the existing stamp
    first_stamp = row["execute_requested_at"]
    resp_again = client.post(
        f"/api/sequence-runs/{run_id}/execute", headers=admin_headers
    )
    assert (
        resp_again.status_code == 202
    ), f"Execute returned {resp_again.status_code}: {resp_again.text}"
    assert _run_row(run_id)["execute_requested_at"] == first_stamp

    # The worker's claim path picks the requested run up and executes it
    assert execute_scheduled_run_once() == run_id
    row = _run_row(run_id)
    assert row["status"] == "completed"
    assert row["started_at"] is not None
    assert row["finished_at"] is not None
    assert sorted(_step_statuses(run_id)) == ["success", "success"]
    assert start_run_calls == [pipeline_id, pipeline_id]

    # A completed run answers 409; an unknown run answers 404
    resp_done = client.post(
        f"/api/sequence-runs/{run_id}/execute", headers=admin_headers
    )
    assert (
        resp_done.status_code == 409
    ), f"Re-execute returned {resp_done.status_code}: {resp_done.text}"
    unknown_id = str(uuid.uuid4())
    resp_unknown = client.post(
        f"/api/sequence-runs/{unknown_id}/execute", headers=admin_headers
    )
    assert (
        resp_unknown.status_code == 404
    ), f"Unknown run returned {resp_unknown.status_code}: {resp_unknown.text}"

    # ------------------------------------------------------------------
    # INGEST_EXECUTOR=inline, ENABLE_INAPI_EGRESS off: 503, nothing happens
    # ------------------------------------------------------------------
    monkeypatch.setattr("app.api.sequence_runs.INGEST_EXECUTOR", "inline")
    monkeypatch.setattr("app.api.sequence_runs.ENABLE_INAPI_EGRESS", False)
    inline_pipeline_id, inline_run_id = _create_fixture(client, admin_headers, "inline")

    resp_blocked = client.post(
        f"/api/sequence-runs/{inline_run_id}/execute", headers=admin_headers
    )
    assert (
        resp_blocked.status_code == 503
    ), f"Execute returned {resp_blocked.status_code}: {resp_blocked.text}"
    detail = resp_blocked.json()["detail"]
    assert "ENABLE_INAPI_EGRESS" in detail
    assert "INGEST_EXECUTOR" in detail

    row = _run_row(inline_run_id)
    assert (row["status"] or "pending") == "pending"
    assert row["execute_requested_at"] is None
    assert _step_statuses(inline_run_id) == []
    assert start_run_calls == [pipeline_id, pipeline_id]

    # ------------------------------------------------------------------
    # INGEST_EXECUTOR=inline, ENABLE_INAPI_EGRESS on: runs in the API
    # ------------------------------------------------------------------
    monkeypatch.setattr("app.api.sequence_runs.ENABLE_INAPI_EGRESS", True)
    resp_inline = client.post(
        f"/api/sequence-runs/{inline_run_id}/execute", headers=admin_headers
    )
    assert (
        resp_inline.status_code == 200
    ), f"Execute returned {resp_inline.status_code}: {resp_inline.text}"
    final = resp_inline.json()
    assert final["status"] == "completed"
    assert sorted(step["status"] for step in final["steps"]) == ["success", "success"]
    assert start_run_calls[-2:] == [inline_pipeline_id, inline_pipeline_id]
